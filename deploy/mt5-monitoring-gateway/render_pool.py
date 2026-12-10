"""Render a fixed-capacity Compose pool on stdout. No Docker API access is required."""

import argparse
import copy
import json
import os
import re
from pathlib import Path

import yaml


def render(template: dict, count: int, state_root: Path, network_prefix: str) -> dict:
    if not 1 <= count <= 50 or not state_root.is_absolute():
        raise ValueError("Use 1–50 slots and an absolute quota-backed state directory")
    if not re.fullmatch("[a-z][a-z0-9]{1,7}", network_prefix):
        raise ValueError("Expected a short unique Linux bridge prefix")
    result = copy.deepcopy(template)
    result["services"] = {}
    result["networks"] = {}
    for number in range(1, count + 1):
        name = f"slot-{number:02d}"
        service = copy.deepcopy(template["x-collector"])
        service["environment"]["MONITOR_BACKEND_ORIGIN"] = "${MONITOR_BACKEND_ORIGIN:?Set HTTPS origin}"
        service["environment"]["MT5_MONITOR_INSTALLATION"] = "${MT5_MONITOR_INSTALLATION:?Set installation id}"
        service["environment"]["MONITOR_SLOT"] = name
        service["environment"]["MONITOR_HISTORY_START"] = "${MONITOR_HISTORY_START:-946684800}"
        service["environment"]["MONITOR_SPOOL_BYTES"] = "${MONITOR_SPOOL_BYTES:-67108864}"
        service["environment"]["MONITOR_HISTORY_LOCK_DIR"] = "/run/monitor-history"
        service["environment"]["MONITOR_HISTORY_CONCURRENCY"] = "${MONITOR_HISTORY_CONCURRENCY:-1}"
        service["networks"] = [name]
        service["volumes"] = [
            {"type": "bind", "source": str(state_root / name), "target": "/state", "bind": {"create_host_path": False}}
        ]
        service["volumes"].append({
            "type": "bind", "source": "${MONITOR_BROKER_REGISTRY:?Set reviewed catalog directory}",
            "target": "/run/monitor-brokers", "read_only": True, "bind": {"create_host_path": False},
        })
        service["volumes"].append(
            {
                "type": "bind",
                "source": str(state_root / "assignments" / name),
                "target": "/run/monitor-assignment",
                "read_only": True,
                "bind": {"create_host_path": False},
            }
        )
        service["volumes"].append(
            {
                "type": "bind",
                "source": str(state_root / "verification" / name),
                "target": "/run/monitor-verifier",
                "read_only": True,
                "bind": {"create_host_path": False},
            }
        )
        service["volumes"].append({
            "type": "bind", "source": str(state_root / "history-locks"), "target": "/run/monitor-history",
            "read_only": True, "bind": {"create_host_path": False},
        })
        result["services"][name] = service
        result["networks"][name] = {"driver_opts": {"com.docker.network.bridge.name": f"{network_prefix}{number:02d}"}}
    result["networks"]["management"] = {}
    result["secrets"] = {"monitor_reader": {"file": "${MONITOR_READER_TOKEN_FILE:?Mount a viewer token}"}}
    result["secrets"]["monitor_signer"] = {"file": "${MONITOR_SIGNER_FILE:?Mount installation signing key}"}
    result["services"]["manager"] = {
        "image": template["x-collector"]["image"],
        "user": "10001:10001",
        "entrypoint": ["python3", "/opt/monitor/manager.py"],
        "restart": "unless-stopped",
        "read_only": True,
        "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"],
        "environment": {
            "MT5_MONITOR_INSTALLATION": "${MT5_MONITOR_INSTALLATION:?Set installation id}",
            "MONITOR_SERVER_COMPANIES": "${MONITOR_SERVER_COMPANIES:?Set server to company JSON mapping}",
            "MONITOR_SLOTS": str(count),
            "MONITOR_BACKEND_ORIGIN": "${MONITOR_BACKEND_ORIGIN:?Set HTTPS origin}",
        },
        "networks": ["management"],
        "secrets": ["monitor_reader", "monitor_signer"],
        "volumes": [
            {
                "type": "bind",
                "source": str(state_root / "assignments"),
                "target": "/assignments",
                "bind": {"create_host_path": False},
            }
        ],
    }
    if os.environ.get("MONITOR_RUNTIME_APPROVAL_FILE"):
        result["secrets"].update(
            runtime_approval={"file": "${MONITOR_RUNTIME_APPROVAL_FILE}"},
            financial_signer={"file": "${MONITOR_FINANCIAL_SIGNER_FILE:?Set verifier key}"},
        )
        for number in range(1, count + 1):
            name = f"slot-{number:02d}"
            result["services"]["verify-" + name] = {
                "image": template["x-collector"]["image"],
                "user": "10001:10001",
                "entrypoint": ["python3", "/opt/monitor/verifier.py"],
                "restart": "unless-stopped",
                "environment": {"MT5_MONITOR_INSTALLATION": "${MT5_MONITOR_INSTALLATION}"},
                "network_mode": "none",
                "read_only": True,
                "cap_drop": ["ALL"],
                "security_opt": ["no-new-privileges:true"],
                "secrets": ["runtime_approval", "financial_signer"],
                "volumes": [
                    str(state_root / "verification" / name) + ":/run/monitor-verifier",
                    str(state_root / "assignments" / name) + ":/assignment:ro",
                    str(state_root / name) + ":/slot:ro",
                ],
            }
    return result


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--slots", type=int, required=True)
    cli.add_argument("--state-root", type=Path, required=True)
    cli.add_argument("--prepare", action="store_true", help="Create missing slot directories as the gateway UID")
    cli.add_argument("--bridge-prefix", default="htmon")
    args = cli.parse_args()
    template = yaml.safe_load(Path(__file__).with_name("compose.yaml").read_text())
    manifest = render(template, args.slots, args.state_root, args.bridge_prefix)
    if args.prepare:
        if os.geteuid() != 10001:
            cli.error("--prepare requires the collector UID 10001 on the host")
        locks = args.state_root / "history-locks"
        locks.mkdir(mode=0o700, parents=True, exist_ok=True)
        if locks.is_symlink() or locks.stat().st_uid != 10001 or locks.stat().st_mode & 0o077:
            cli.error("Insecure history lock directory")
        for number in range(args.slots):
            fd = os.open(locks / str(number), os.O_CREAT | os.O_NOFOLLOW | os.O_RDONLY, 0o600)
            os.close(fd)
        for index in range(1, args.slots + 1):
            name = f"slot-{index:02d}"
            for directory in (
                args.state_root / name,
                args.state_root / "assignments" / name,
                args.state_root / "verification" / name,
            ):
                directory.mkdir(mode=0o700, parents=True, exist_ok=True)
                if directory.is_symlink() or directory.stat().st_uid != 10001 or directory.stat().st_mode & 0o077:
                    cli.error(f"Insecure slot directory: {directory}")
    print(json.dumps(manifest, indent=2))
