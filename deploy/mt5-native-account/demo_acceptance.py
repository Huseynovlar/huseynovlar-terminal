#!/usr/bin/env python3
"""Run the isolated Native Account Gateway diagnostic acceptance on Linux."""

import argparse
import getpass
import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import time
import warnings
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
CA_MOUNT = "/run/native/backend-ca.pem"
VIEWER_MOUNT = "/run/secrets/monitor_reader"
SIGNER_MOUNT = "/run/secrets/monitor_signer"
DOCKER = ["docker", "--host", "unix:///var/run/docker.sock"]
STATES = {0: "CAPTURED", 3: "LOGIN_REJECTED"}
DIAGNOSTIC_STAGES = {"input", "connect", "handshake", "login", "read", "account", "positions", "snapshot",
                     "history", "demo_scope", "evidence"}
DIAGNOSTIC_CLASSES = {"unavailable", "cancelled", "timeout", "transport", "login_rejected", "command_rejected",
                      "unexpected_command", "invalid_body", "header_size", "payload_size", "direction",
                      "ciphertext", "padding", "response_envelope", "outside_window", "demo_scope_unverified"}
DIAGNOSTIC_NUMBERS = {
    "generation": 2**64 - 1, "command": 65535, "expected_command": 65535, "status": 255,
    "frame_bytes": 2**32 - 1, "declared_bytes": 2**32 - 1, "direction": 2**32 - 1, "body_bytes": 2**32 - 1,
}

class DemoError(ValueError):
    pass


def run(command, *, capture=False, env=None):
    return subprocess.run(command, cwd=ROOT, env=env, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def write_private(path, value):
    with path.open("x", encoding="utf-8") as file:
        json.dump(value, file, indent=2)
        file.write("\n")


def read_json(path):
    with path.open(encoding="utf-8") as file:
        return json.load(file)


def require(condition, message):
    if not condition:
        raise DemoError(message)


def stamp():
    return datetime.now(UTC).isoformat(timespec="seconds")


def probe_diagnostic(value):
    if (not isinstance(value, dict) or not isinstance(value.get("stage"), str)
            or not isinstance(value.get("class"), str) or value["stage"] not in DIAGNOSTIC_STAGES
            or value["class"] not in DIAGNOSTIC_CLASSES):
        return None
    return {"stage": value["stage"], "class": value["class"], **{
        key: value[key] for key, limit in DIAGNOSTIC_NUMBERS.items()
        if type(value.get(key)) is int and 0 <= value[key] <= limit
    }}


def private_state(path):
    state = path.resolve(strict=True)
    require(ROOT not in state.parents and state != ROOT and state.is_dir()
            and re.fullmatch(r"stage7-native-demo\.[a-z0-9A-Z_]{6,24}", state.name)
            and state.stat().st_uid == os.getuid() and state.stat().st_mode & 0o077 == 0,
            "use an operator-owned private stage7-native-demo.XXXXXX directory outside the checkout")
    return state


def demo_config(state):
    config = read_json(state / "config.json")
    origin = urlsplit(config["backend_origin"])
    require(origin.scheme == "https" and origin.hostname and not origin.username and not origin.password
            and origin.hostname.lower().rstrip(".") not in {"huseynovlar.org", "terminal.huseynovlar.org"}
            and origin.path in ("", "/") and not origin.query and not origin.fragment,
            "configure the distinct HTTPS origin of the isolated Stage 7 backend")
    require(re.fullmatch(r"stage7-native-demo-[a-z0-9-]{3,48}", config["installation"])
            and config["max_sessions"] in (1, 2) and 1 <= config["parallel_dials"] <= config["max_sessions"]
            and config["parallel_history"] == 1 and config["reader_token_file"] == VIEWER_MOUNT
            and config["assignment_signer_file"] == SIGNER_MOUNT
            and config.get("backend_ca_file", "") in ("", CA_MOUNT),
            "use the isolated installation prefix, one or two sessions and the standard demo mounts")
    ids = config["connection_ids"]
    require(len(ids) == config["max_sessions"] and len(set(ids)) == len(ids)
            and all(str(UUID(item)) == item for item in ids),
            "allowlist the exact demo connection UUIDs")
    return config


def demo_plan(state, config):
    plan = read_json(state / "plan.json")
    accounts = plan["demo_accounts"]
    require(set(accounts) in ({"a"}, {"a", "b"})
            and {item["connection_id"] for item in accounts.values()} == set(config["connection_ids"])
            and len(accounts) == config["max_sessions"]
            and all(item["server"] in config["endpoints"] and re.fullmatch(r"[1-9][0-9]{0,19}", item["login"])
                    and int(item["login"]) < 2**64 for item in accounts.values())
            and len({(item["server"], item["login"]) for item in accounts.values()}) == len(accounts),
            "map the approved demo logins, servers and connection UUIDs in the private plan")
    demo_windows(plan["windows"])
    return plan


def demo_windows(bounds_by_name):
    require(set(bounds_by_name) == {"w1", "w2"}, "provide history windows w1 and w2")
    windows = []
    for key in ("w1", "w2"):
        bounds = bounds_by_name[key]
        require(set(bounds) == {"from", "until"}, "provide from and until for each history window")
        start, end = (datetime.fromisoformat(bounds[side]) for side in ("from", "until"))
        require(start.utcoffset() == end.utcoffset() == timedelta(0) and not start.microsecond and not end.microsecond
                and timedelta(0) < end - start <= timedelta(hours=24) and end <= datetime.now(UTC),
                "configure two completed UTC windows of at most 24 hours at second precision")
        windows.append((start, end))
    require(windows[0] != windows[1] and max(w[0] for w in windows) < min(w[1] for w in windows),
            "choose two distinct, overlapping history windows")
    return windows


def source_digest():
    native = ROOT / "mt5_native"
    inputs = sorted([*native.rglob("*.go"), native / "go.mod", native / "LICENSE",
                     HERE / "Dockerfile", HERE / "Dockerfile.dockerignore", HERE / "compose.yml",
                     HERE / "gateway-stand.compose.yml"])
    digest = hashlib.sha256()
    for path in inputs:
        digest.update(str(path.relative_to(ROOT)).encode() + b"\0")
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


class Demo:
    def __init__(self, state):
        self.state = state
        suffix = hashlib.sha256(str(state).encode()).hexdigest()[:16]
        self.project = "stage7-native-demo-" + suffix
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith(("BUILDX_", "COMPOSE_", "DOCKER_"))}
        self.env["BUILDX_BUILDER"] = "default"
        self.env.update(NATIVE_MT5_CONFIG_FILE=str(state / "config.json"),
                        NATIVE_MT5_READER_FILE=str(state / "reader"),
                        NATIVE_MT5_SIGNER_FILE=str(state / "assignment-signer.pem"),
                        NATIVE_MT5_BACKEND_CA_FILE="/dev/null", NATIVE_MT5_ACCOUNT_ENABLED="false")
        self.compose_files = ["-f", str(HERE / "compose.yml")]
        marker = state / "stand-live.json"
        if marker.is_file():
            stand_project = "stage7-native-stand-" + suffix
            require(read_json(marker) == {"project": stand_project}, "isolated stand project witness mismatch")
            self.env["NATIVE_STAGE7_STAND_EDGE"] = stand_project + "_edge"
            self.compose_files += ["-f", str(HERE / "gateway-stand.compose.yml")]

    def docker(self, *args, capture=False):
        return run([*DOCKER, *args], capture=capture, env=self.env)

    def compose(self, *args, capture=False):
        return self.docker("compose", "--env-file", "/dev/null", "-p", self.project,
                           *self.compose_files, "--profile", "native-account",
                           *args, capture=capture)

    def build(self):
        require(not (self.state / "build.json").exists(), "use a fresh demo directory for a new build")
        sha = run(["git", "rev-parse", "HEAD"], capture=True).strip()
        run(["git", "diff", "--quiet", "--"])
        tree = run(["git", "write-tree"], capture=True).strip()
        digest = source_digest()
        revision = f"{sha[:12]}-{digest[:16]}"
        self.env["NATIVE_MT5_REVISION"] = revision
        self.compose("config", "--quiet")
        self.compose("build", "gateway")
        image = f"huseynovlar-native-account:{revision}"
        image_id = self.docker("image", "inspect", "--format", "{{.Id}}", image, capture=True).strip()
        platform = self.docker("image", "inspect", "--format", "{{.Os}}/{{.Architecture}}",
                               image, capture=True).strip()
        require(platform in {"linux/amd64", "linux/arm64"}, "unexpected image platform")
        require(self.docker("run", "--rm", "--network", "none", image, "version", capture=True).strip()
                == revision, "image revision does not match the reviewed source")
        disabled = subprocess.run([*DOCKER, "run", "--rm", "--network", "none", image],
                                  cwd=ROOT, env=self.env, check=False, capture_output=True, text=True)
        require(disabled.returncode == 1 and "native account gateway is disabled" in disabled.stderr,
                "image failed the disabled-by-default check")
        self.docker("buildx", "build", "--platform", platform, "--target", "probe-artifact",
                    "--output", f"type=local,dest={self.state / 'tools'}",
                    "-f", str(HERE / "Dockerfile"), str(ROOT))
        require(source_digest() == digest, "source changed during the build")
        probe = self.state / "tools" / "account-probe"
        require(probe.is_file() and os.access(probe, os.X_OK), "account-probe export is missing")
        build = {"git_base": sha, "git_tree": tree, "source_sha256": digest, "revision": revision, "image_id": image_id,
                 "platform": platform, "probe_sha256": hashlib.sha256(probe.read_bytes()).hexdigest()}
        write_private(self.state / "build.json", build)
        print(json.dumps(build, indent=2))

    def use_build(self):
        build = read_json(self.state / "build.json")
        require(re.fullmatch(r"[0-9a-f]{12}-[0-9a-f]{16}", build["revision"]), "invalid build revision")
        require(source_digest() == build["source_sha256"], "native source differs from the recorded build")
        self.env["NATIVE_MT5_REVISION"] = build["revision"]
        return build

    def start(self):
        build = self.use_build()
        config = demo_config(self.state)
        demo_plan(self.state, config)
        config_path = self.state / "config.json"
        require(config_path.is_file() and not config_path.is_symlink() and config_path.stat().st_mode & 0o004,
                "non-secret config must be readable by the container inside the private state directory")
        for name in ("reader", "assignment-signer.pem"):
            path = self.state / name
            require(path.is_file() and not path.is_symlink() and path.stat().st_uid == 10001
                    and path.stat().st_mode & 0o077 == 0, f"{name} must be private and owned by UID 10001")
        if config.get("backend_ca_file"):
            ca = self.state / "backend-ca.pem"
            require(ca.is_file() and not ca.is_symlink(), "provide the private demo CA bundle")
            self.env["NATIVE_MT5_BACKEND_CA_FILE"] = str(ca)
        image = "huseynovlar-native-account:" + build["revision"]
        require(self.docker("image", "inspect", "--format", "{{.Id}}", image, capture=True).strip()
                == build["image_id"], "local image differs from the accepted build metadata")
        self.env["NATIVE_MT5_ACCOUNT_ENABLED"] = "true"
        self.compose("up", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "60", "gateway")
        return self.status()

    def status(self):
        container = self.compose("ps", "-q", "gateway", capture=True).strip()
        require(re.fullmatch(r"[0-9a-f]{12,64}", container), "expected exactly one running demo gateway")
        hardening = self.docker("inspect", "--format",
                                "{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{json .HostConfig.CapDrop}} "
                                "{{json .HostConfig.SecurityOpt}} {{.HostConfig.Privileged}} "
                                "{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} "
                                "{{len .HostConfig.PortBindings}} {{.HostConfig.LogConfig.Type}}",
                                container, capture=True).strip()
        require(hardening in (
            '10001:10001 true ["ALL"] ["no-new-privileges:true"] false 536870912 2000000000 64 0 local',
            '10001:10001 true ["ALL"] ["no-new-privileges=true"] false 536870912 2000000000 64 0 local',
        ), "running gateway does not match the approved container hardening")
        mounts = self.docker("inspect", "--format",
                             '{{range .Mounts}}{{printf "%s %s %t\\n" .Destination .Type .RW}}{{end}}',
                             container, capture=True).splitlines()
        require(set(filter(None, mounts)) == {f"{path} bind false" for path in
                ("/run/native/config.json", VIEWER_MOUNT, SIGNER_MOUNT, CA_MOUNT)},
                "running gateway mounts differ from the four private read-only binds")
        log_limits = self.docker("inspect", "--format",
                                  '{{index .HostConfig.LogConfig.Config "max-size"}} {{index .HostConfig.LogConfig.Config "max-file"}}',
                                  container, capture=True).strip()
        require(log_limits == "10m 3", "running gateway log rotation differs from the approved limits")
        pid = self.docker("inspect", "--format", "{{.State.Pid}}", container, capture=True).strip()
        require(pid.isdigit() and int(pid) > 1, "gateway process is not running")
        enter = ([] if os.geteuid() == 0 else ["sudo"]) + ["nsenter", "-t", pid, "-n", "--"]
        reply = {}
        for path in ("healthz", "readyz", "status"):
            result = run([*enter, "curl", "--noproxy", "*", "--max-time", "5", "-sS",
                          "-w", "\n%{http_code}", f"http://127.0.0.1:8091/{path}"], capture=True)
            body, code = result.rsplit("\n", 1)
            reply[path] = int(code)
            if path == "status" and code == "200":
                reply["pool"] = json.loads(body)
        require((reply["healthz"], reply["readyz"], reply["status"]) == (200, 503, 200),
                "unexpected health or fail-closed readiness response")
        require(reply["pool"]["published_snapshots"] == 0 and reply["pool"]["accepted_history_windows"] == 0,
                "diagnostic gateway reported financial delivery")
        result = {"utc": stamp(), **reply}
        print(json.dumps(result, indent=2))
        return result

    def observe(self):
        expected = len(demo_plan(self.state, demo_config(self.state))["demo_accounts"])
        deadline = time.monotonic() + 90
        while True:
            status = self.status()
            pool = status["pool"]
            if pool["directory_available"] is True and pool["active"] == expected and pool["captures"] >= expected:
                write_private(self.state / "live-observation.json", status)
                return
            require(time.monotonic() < deadline, "demo sessions or pool captures were unavailable within 90 seconds")
            time.sleep(3)

    def rollback(self):
        self.compose("stop", "gateway")

    def cleanup(self):
        self.compose("down")

    def finish(self):
        try:
            self.rollback()
            require(not self.compose("ps", "-q", "gateway", capture=True).strip(),
                    "demo gateway remains running after rollback")
        finally:
            self.cleanup()
        require(not self.compose("ps", "-a", "-q", "gateway", capture=True).strip()
                and not self.docker("network", "ls", "--quiet", "--filter",
                                    f"label=com.docker.compose.project={self.project}", capture=True).strip(),
                "demo gateway or its project network remains after cleanup")
        write_private(self.state / "final-cleanup.json", {"utc": stamp(), "status": "PASS"})

    def runtime(self):
        report = self.state / "runtime-acceptance.json"
        require(not report.exists(), "use a fresh demo directory for a new runtime report")
        demo_plan(self.state, demo_config(self.state))
        if not (self.state / "build.json").exists():
            self.build()
        require(not self.compose("ps", "-a", "-q", "gateway", capture=True).strip(),
                "runtime acceptance requires a fresh Compose project")
        outcome = {"utc": stamp(), "runtime": "FAIL", "rollback": "FAIL", "cleanup": "FAIL"}
        try:
            outcome["status"] = self.start()
            outcome["runtime"] = "PASS"
        finally:
            try:
                self.rollback()
                require(not self.compose("ps", "-q", "gateway", capture=True).strip(),
                        "demo gateway remains running after rollback")
                outcome["rollback"] = "PASS"
            finally:
                try:
                    self.cleanup()
                    require(not self.compose("ps", "-a", "-q", "gateway", capture=True).strip(),
                            "demo gateway remains after cleanup")
                    outcome["cleanup"] = "PASS"
                finally:
                    write_private(report, outcome)

    def probe(self, case, check_password=None):
        build = self.use_build()
        config = demo_config(self.state)
        plan = demo_plan(self.state, config)
        alias, role, *window = case.split("-")
        require(alias in plan["demo_accounts"], "this case requires another registered demo account")
        account = plan["demo_accounts"][alias]
        server, login = account["server"], account["login"]
        endpoint = config["endpoints"][server][0]
        binding = hashlib.sha256(json.dumps([account, endpoint, build["probe_sha256"]], sort_keys=True).encode()).hexdigest()
        if role in ("master", "wrong"):
            verification = self.state / f"{alias}-investor-w1.result.json"
            require(verification.is_file(), "first run the Investor Mode probe for this demo account")
            verified = read_json(verification)
            require(verified.get("demo_investor_confirmed") is True and verified.get("demo_binding") == binding,
                    "first confirm Investor Mode with this demo account and probe build")
        program = self.state / "tools" / "account-probe"
        require(hashlib.sha256(program.read_bytes()).hexdigest() == build["probe_sha256"],
                "probe does not match the recorded build")
        result_path = self.state / f"{case}.result.json"
        evidence = self.state / f"{case}.evidence.json"
        require(not result_path.exists() and not evidence.exists(), "this case already has evidence")
        require(sys.stdin.isatty(), "enter demo credentials directly in a local SSH tty")
        args = [program, "-server", server, "-address", endpoint["address"], "-tls-name", endpoint["tls_name"],
                "-output", evidence]
        if window and window[0] in ("w1", "w2"):
            bounds = plan["windows"][window[0]]
            args.extend(["-history-from", bounds["from"], "-history-until", bounds["until"]])
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            password = getpass.getpass(f"Demo {alias.upper()} {role} password: ")
        if check_password:
            check_password(role, password)
        result = subprocess.run(args, check=False, input=f"{login}\n{password}\n", text=True, capture_output=True)
        del login, password
        outcome = STATES.get(result.returncode, "ERROR")
        try:
            diagnostic = probe_diagnostic(json.loads(result.stderr))
        except (ValueError, TypeError):
            diagnostic = None
        investor_confirmed = False
        if outcome == "CAPTURED" and role == "investor":
            observed = read_json(evidence)["account"]
            access = observed["broker_access"]
            investor_confirmed = (access["account_kind"] == 1 and access["investor_mode"] is True
                                  and bool(access["flags"] & 0x0008) and not access["password_reset"]
                                  and observed["broker_server"] == server)
        write_private(result_path, {"case": case, "utc": stamp(), "outcome": outcome, "diagnostic": diagnostic,
                                    "demo_investor_confirmed": investor_confirmed, "demo_binding": binding})
        print(f"{case}: {outcome}")
        if diagnostic:
            print(json.dumps(diagnostic))
        require(outcome == ("LOGIN_REJECTED" if role == "wrong" else "CAPTURED"),
                "unexpected probe result; review the case before continuing")
        require(role != "investor" or investor_confirmed, "demo Investor Mode observation did not match the plan")

    def matrix(self):
        plan = demo_plan(self.state, demo_config(self.state))
        key = os.urandom(32)
        for alias in plan["demo_accounts"]:
            seen = {}

            def check_password(role, password, seen=seen):
                digest = hmac.digest(key, password.encode(), "sha256")
                require(all(hmac.compare_digest(digest, previous) == (role == label)
                            for label, previous in seen.items()), "demo passwords do not match their intended roles")
                seen[role] = digest

            for case in CASES:
                if case.startswith(alias + "-"):
                    self.probe(case, check_password)
            write_private(self.state / f"{alias}-credential-matrix.json", {"distinct": True})


CASES = tuple(f"{alias}-{case}" for alias in ("a", "b")
              for case in ("investor-w1", "investor-w2", "master", "wrong", "investor-reconnect"))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", type=Path)
    parser.add_argument("action", choices=("validate", "build", "start", "status", "runtime", "observe", "matrix",
                                          "probe", "rollback", "cleanup", "finish"))
    parser.add_argument("case", nargs="?", choices=CASES)
    args = parser.parse_args()
    require((args.action == "probe") == (args.case is not None), "only probe accepts a case")
    demo = Demo(private_state(args.state))
    if args.action == "validate":
        demo_plan(demo.state, demo_config(demo.state))
        print("Demo config valid")
    elif args.action == "probe":
        demo.probe(args.case)
    else:
        getattr(demo, args.action)()


if __name__ == "__main__":
    try:
        main()
    except DemoError as error:
        sys.exit(str(error))
    except (ValueError, KeyError, TypeError, OSError, EOFError, subprocess.CalledProcessError,
            getpass.GetPassWarning):
        sys.exit("Demo acceptance action failed. Check the isolated configuration and the command result.")
