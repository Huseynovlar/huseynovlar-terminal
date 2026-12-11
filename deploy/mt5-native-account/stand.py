#!/usr/bin/env python3
"""Provision a disposable Stage 7 terminal and bind its demo registrations to the gateway."""

import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import socket
import ssl
import subprocess
import sys
from pathlib import Path
from uuid import UUID

from demo_acceptance import (
    CA_MOUNT,
    DOCKER,
    HERE,
    SIGNER_MOUNT,
    VIEWER_MOUNT,
    Demo,
    DemoError,
    demo_config,
    demo_plan,
    demo_windows,
    private_state,
    read_json,
    require,
    run,
    stamp,
    write_private,
)

HOST = "stage7-demo.localhost"
READER = "reader"
PORT_MIN = 1024


def plan_input(state):
    plan = read_json(state / "stand.json")
    require(set(plan) == {"port", "endpoints", "companies", "demo_accounts", "windows"},
            "use the fields from stand.example.json")
    require(type(plan["port"]) is int and PORT_MIN <= plan["port"] <= 65535, "choose a non-privileged loopback port")
    accounts = plan["demo_accounts"]
    require(set(accounts) in ({"a"}, {"a", "b"}), "specify demo A and optionally B")
    identities = set()
    for account in accounts.values():
        require(set(account) == {"login", "server"} and isinstance(account["login"], str)
                and re.fullmatch("[1-9][0-9]{0,19}", account["login"]) and int(account["login"]) < 2**64
                and re.fullmatch(r"(?=.{1,128}$)[A-Za-z0-9][A-Za-z0-9_.-]*(?:Demo|Trial)[A-Za-z0-9_.-]*", account["server"], re.IGNORECASE),
                "specify a valid login and explicitly named Demo or Trial server")
        identities.add((account["login"], account["server"]))
    servers = {server for _, server in identities}
    require(len(identities) == len(accounts) and servers == set(plan["companies"]) == set(plan["endpoints"]),
            "use distinct demo identities and exact server maps")
    require(all(isinstance(company, str) and re.fullmatch(r"[\w .&()-]{1,80}", company)
                for company in plan["companies"].values()), "invalid broker company")
    for endpoints in plan["endpoints"].values():
        require(isinstance(endpoints, list) and 1 <= len(endpoints) <= 4, "supply up to four approved endpoints per server")
        for endpoint in endpoints:
            require(set(endpoint) == {"address", "tls_name"}
                    and re.fullmatch(r"(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\]):443", endpoint["address"])
                    and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,252}", endpoint["tls_name"]),
                    "supply approved TLS endpoints on port 443")
    demo_windows(plan["windows"])
    return plan


def private_bytes(path, value):
    with path.open("xb") as stream:
        stream.write(value)


class LoopbackHTTPS(http.client.HTTPSConnection):
    def connect(self):
        peer = socket.create_connection(("127.0.0.1", self.port), self.timeout)
        try:
            self.sock = self._context.wrap_socket(peer, server_hostname=self.host)
        except Exception:
            peer.close()
            raise


class Stand:
    def __init__(self, state):
        self.state = state
        self.spec = plan_input(state)
        self.port = self.spec["port"]
        self.origin = f"https://{HOST}:{self.port}"
        self.project = "stage7-native-stand-" + hashlib.sha256(str(state).encode()).hexdigest()[:16]
        self.demo = Demo(state)
        self.env = dict(self.demo.env, STAGE7_STATE=str(state), STAGE7_PORT=str(self.port),
                        STAGE7_REVISION=self.project.removeprefix("stage7-native-stand-"))

    def validate(self):
        print("Isolated stand input validated")

    def compose(self, *args, capture=False):
        return run([*DOCKER, "compose", "--env-file", "/dev/null", "-p", self.project,
                    "-f", str(HERE / "stand.compose.yml"), *args], env=self.env, capture=capture)

    def request(self, method, path, body=None, token=None, expect=200):
        context = ssl.create_default_context(cafile=self.state / "backend-ca.pem")
        connection = LoopbackHTTPS(HOST, self.port, timeout=10, context=context)
        headers = {"Origin": self.origin, "Accept": "application/json"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            connection.request(method, path, json.dumps(body) if body is not None else None, headers=headers)
            response = connection.getresponse()
            require(response.status == expect, f"unexpected status {response.status} for {method} {path}")
            if "application/json" in response.headers.get("Content-Type", "") and response.status != 204:
                return json.loads(response.read(4 * 1024 * 1024))
            return response.headers.get("Content-Type", "")
        finally:
            connection.close()

    def api(self, method, path, body=None, token=None, expect=200):
        return self.request(method, "/api/v1" + path, body, token, expect)

    def websocket(self, token):
        context = ssl.create_default_context(cafile=self.state / "backend-ca.pem")
        connection = LoopbackHTTPS(HOST, self.port, timeout=10, context=context)
        try:
            key = base64.b64encode(os.urandom(16)).decode()
            connection.request("GET", "/api/v1/ws/live", headers={
                "Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13",
                "Sec-WebSocket-Key": key, "Origin": self.origin, "Cookie": "ht_access_token=" + token,
            })
            response = connection.getresponse()
            accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode(),
                                                   usedforsecurity=False).digest()).decode()
            require(response.status == 101 and response.headers.get("Sec-WebSocket-Accept") == accept,
                    "authenticated frontend WSS upgrade failed")
        finally:
            connection.close()

    def owned(self, file, uid, gid):
        command = [] if os.geteuid() == 0 else ["sudo"]
        run([*command, "chown", f"{uid}:{gid}", str(self.state / file)])

    def environments(self, assignment_key):
        postgres, redis = secrets.token_hex(24), secrets.token_hex(24)
        private_bytes(self.state / "postgres-password", postgres.encode())
        private_bytes(self.state / "redis.conf", f"bind 0.0.0.0\nprotected-mode yes\nrequirepass {redis}\nsave \"\"\n".encode())
        private_bytes(self.state / "redis.env", f"REDISCLI_AUTH={redis}\n".encode())
        values = {
            "ENVIRONMENT": "staging",
            "TERMINAL_DOMAIN": HOST, "TERMINAL_ORIGIN": self.origin, "WEBAUTHN_RP_ID": HOST,
            "DATABASE_URL": f"postgresql+asyncpg://stage7:{postgres}@postgres:5432/stage7",
            "REDIS_URL": f"redis://:{redis}@redis:6379/0",
            "JWT_SECRET_KEY": secrets.token_hex(32), "VAULT_MASTER_KEY": secrets.token_hex(32),
            "COOKIE_SECURE": "true",
            "INTEGRATIONS_ENV_PATH": "/dev/null", "MT5_MONITOR_ENABLED": "true",
            "MT5_MONITOR_INSTALLATION": self.demo.project, "MT5_MONITOR_KEY_ID": self.demo.project,
            "MT5_MONITOR_KEK_FILE": "/run/monitor-kek", "MT5_MONITOR_NATIVE_ASSIGNMENT_PUBLIC_KEY": assignment_key,
            "MT5_MONITOR_NATIVE_SERVER_MODES": json.dumps(dict.fromkeys(self.spec["endpoints"], "DEMO")),
            "MT5_MONITOR_SERVERS": ",".join(self.spec["endpoints"]),
            "MONITOR_SERVER_COMPANIES": json.dumps(self.spec["companies"]),
            "BALANCE_LEDGER_ENABLED": "true", "BALANCE_LEDGER_READS": "true",
            "BACKUP_DIR": "/tmp/stage7-backups",
        }
        private_bytes(self.state / "backend.env", "".join(f"{k}={json.dumps(v)}\n" for k, v in values.items()).encode())

    def prepare(self):
        # Reserve the loopback listener without starting a service or touching a different project.
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", self.port))
        for file in ("backend.env", "stand-live.json", "owner.json", "assignment-signer.pem", "reader"):
            require(not (self.state / file).exists(), "prepare a new operator-owned demo directory")
        require(not self.compose_project_resources(), "the isolated project already has resources")
        run(["git", "diff", "--quiet", "--"])
        tree = run(["git", "write-tree"], capture=True).strip()
        source = self.state / "source"
        source.mkdir()
        archive = self.state / "source.tar"
        run(["git", "archive", "--format=tar", "-o", str(archive), tree])
        try:
            run(["tar", "-xf", str(archive), "-C", str(source)])
        finally:
            archive.unlink()
        private_bytes(self.state / "monitor-kek", os.urandom(32))
        run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(self.state / "assignment-signer.pem")])
        assignment = run(["openssl", "pkey", "-in", str(self.state / "assignment-signer.pem"), "-pubout"], capture=True)
        run(["openssl", "req", "-x509", "-newkey", "ed25519", "-nodes", "-days", "7", "-subj", f"/CN={HOST}",
             "-addext", f"subjectAltName=DNS:{HOST}", "-addext", "extendedKeyUsage=serverAuth",
             "-keyout", str(self.state / "edge-key.pem"), "-out", str(self.state / "edge-cert.pem")])
        private_bytes(self.state / "backend-ca.pem", (self.state / "edge-cert.pem").read_bytes())
        (self.state / "backend-ca.pem").chmod(0o644)
        self.environments(assignment)
        self.compose("config", "--quiet")
        self.compose("pull", "edge", "postgres", "redis")
        self.compose("build", "backend", "frontend")
        app_image = "stage7-demo-backend:" + self.env["STAGE7_REVISION"]
        uid, gid = self.image_ids(app_image, "app")
        redis = "redis:7-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe"
        redis_uid, redis_gid = self.image_ids(redis, "redis")
        self.owned("monitor-kek", uid, gid)
        self.owned("redis.conf", redis_uid, redis_gid)
        self.owned("assignment-signer.pem", 10001, 10001)
        write_private(self.state / "stand-live.json", {"project": self.project})
        self.compose("up", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "90", "postgres", "redis")
        self.compose("run", "--rm", "--no-deps", "backend", "alembic", "upgrade", "head")
        self.compose("up", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "180")
        require(self.request("GET", "/healthz").get("status") == "ok", "isolated HTTPS backend health check failed")
        require("text/html" in self.request("GET", "/auth/v2/login"), "isolated frontend login page failed")
        require(self.api("GET", "/auth/status") == {"initialized": False}, "isolated database is not empty")
        owner = {"username": "stage7-owner", "password": "Stage7!Aa9" + secrets.token_urlsafe(24)}
        write_private(self.state / "owner.json", owner)
        admin = self.api("POST", "/auth/bootstrap", {**owner, "email": "stage7-owner@example.com"},
                         expect=201)["access_token"]
        profile = self.api("POST", "/profiles", {"name": "Stage 7 Exness demo"}, admin, expect=201)["id"]
        require(str(UUID(profile)) == profile, "invalid isolated profile returned by the backend")
        with (self.state / "backend.env").open("a", encoding="utf-8") as stream:
            stream.write(f"MT5_MONITOR_EXNESS_PROFILE_ID={profile}\n")
        self.compose("up", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "150", "backend", "worker")
        admin = self.login()
        token = self.api("POST", "/auth/api-tokens", {"name": "Stage 7 diagnostic gateway"}, admin, expect=201)
        require(token["scope"] == "read_only", "backend returned an unexpected viewer token scope")
        private_bytes(self.state / READER, (token["token"] + "\n").encode())
        self.owned(READER, 10001, 10001)
        require(self.api("GET", "/accounts/monitoring?view=native", token=token["token"]) == [],
                "expected an empty Stage 7 directory and a readable viewer route")
        self.api("POST", "/profiles", {"name": "Viewer cannot write"}, token["token"], expect=403)
        self.websocket(admin)
        require(run(["git", "write-tree"], capture=True).strip() == tree, "checkout tree changed during stand build")
        write_private(self.state / "stand-bootstrap.json", {"utc": stamp(), "status": "PASS", "git_tree": tree,
                      "checks": ["migrations", "tls", "frontend", "empty_db", "viewer_read", "viewer_read_only",
                                 "authenticated_wss"]})
        print(f"Demo UI {self.origin} (loopback only)")
        print(f"Private UI login file {self.state / 'owner.json'}")

    def compose_project_resources(self):
        resources = []
        for args in (("ps", "-aq"), ("network", "ls", "-q"), ("volume", "ls", "-q")):
            resources.append(self.demo.docker(*args, "--filter", f"label=com.docker.compose.project={self.project}",
                                              capture=True).strip())
        return any(resources)

    def image_ids(self, image, user):
        return [int(self.demo.docker("run", "--rm", "--network", "none", "--entrypoint", "id",
                                     image, flag, user, capture=True)) for flag in ("-u", "-g")]

    def login(self):
        return self.api("POST", "/auth/login", read_json(self.state / "owner.json"))["access_token"]

    def bind(self):
        witness = read_json(self.state / "stand-bootstrap.json")
        require(witness["status"] == "PASS" and witness["git_tree"] == run(["git", "write-tree"], capture=True).strip(),
                "prepare the isolated stand with the current Git tree first")
        rows = self.api("GET", "/accounts/monitoring?view=native", token=self.login())
        by_identity = {(row["login"], row["server"]): row for row in rows}
        plan = {"windows": self.spec["windows"], "demo_accounts": {}}
        for alias, account in self.spec["demo_accounts"].items():
            row = by_identity.get((account["login"], account["server"]))
            require(row and row["desired"] == "RUNNING" and row["password_configured"],
                    f"register demo {alias.upper()} in the isolated account UI and leave it running")
            plan["demo_accounts"][alias] = dict(account, connection_id=str(UUID(row["id"])))
        require(len(rows) == len(plan["demo_accounts"]), "unexpected registration in the isolated stand")
        config = {"backend_origin": self.origin, "installation": self.demo.project, "backend_ca_file": CA_MOUNT,
                  "reader_token_file": VIEWER_MOUNT, "assignment_signer_file": SIGNER_MOUNT,
                  "connection_ids": [row["connection_id"] for row in plan["demo_accounts"].values()],
                  "endpoints": self.spec["endpoints"], "max_sessions": len(rows), "parallel_dials": len(rows),
                  "parallel_history": 1, "history_start": min(start for start, _ in demo_windows(plan["windows"])).isoformat()}
        write_private(self.state / "config.json", config)
        (self.state / "config.json").chmod(0o644)
        write_private(self.state / "plan.json", plan)
        demo_plan(self.state, demo_config(self.state))
        for name in ("reference", "operator-checks"):
            if not (self.state / f"{name}.json").exists():
                initial = {}
                if name == "operator-checks":
                    initial = read_json(HERE / "operator-checks.example.json")
                write_private(self.state / f"{name}.json", initial)

    def audit(self):
        counts = self.compose(
            "exec", "-T", "postgres", "psql", "-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-U", "stage7", "-d", "stage7",
            "-c", "BEGIN READ ONLY; SELECT count(*) FROM mt5_monitor_connections "
            "WHERE snapshot IS NOT NULL OR projection IS NOT NULL OR history_until IS NOT NULL OR account_id IS NOT NULL; "
            "SELECT count(*) FROM mt5_monitor_receipts; SELECT count(*) FROM mt5_monitor_historical_orders; "
            "SELECT count(*) FROM trading_accounts; SELECT count(*) FROM deals; SELECT count(*) FROM balance_operations; "
            "SELECT count(*) FROM ledger_events; COMMIT;", capture=True).splitlines()
        require(len(counts) == 9 and counts[0] == "BEGIN" and counts[-1] == "COMMIT"
                and all(value.isdecimal() for value in counts[1:-1]), "unexpected stand financial audit result")
        names = ("financial_connections", "history_receipts", "history_orders", "accounts", "deals",
                 "balance_operations", "ledger_events")
        evidence = dict(zip(names, map(int, counts[1:-1]), strict=True))
        passed = not any(evidence.values())
        write_private(self.state / "stand-audit.json", {"utc": stamp(), "status": "PASS" if passed else "FAIL",
                      "counts": evidence})
        require(passed, "diagnostic run wrote financial records")

    def down(self):
        marker = self.state / "stand-live.json"
        if marker.is_file():
            require(read_json(marker)["project"] == self.project, "stand project witness mismatch")
            self.compose("down")
            for args in (("ps", "-aq"), ("network", "ls", "-q")):
                require(not self.demo.docker(*args, "--filter", f"label=com.docker.compose.project={self.project}",
                                             capture=True).strip(), "stand resources remain after scoped shutdown")
            write_private(self.state / "stand-shutdown.json", {"utc": stamp(), "status": "PASS"})


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", type=Path)
    parser.add_argument("action", choices=("validate", "prepare", "bind", "audit", "down"))
    args = parser.parse_args()
    try:
        getattr(Stand(private_state(args.state)), args.action)()
    except DemoError as error:
        sys.exit(str(error))
    except (ValueError, KeyError, TypeError, OSError, http.client.HTTPException, subprocess.CalledProcessError):
        sys.exit("Isolated stand action failed. Check scoped service state and the private operator plan.")
