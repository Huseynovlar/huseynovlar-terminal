"""Assign connections to private slots, using only the installation's read API."""

import json
import os
import ssl
import time
import urllib.request
from pathlib import Path
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5


def publish(directory, document):
    document["expires_at"] = int(time.time()) + 20
    temp = directory / ".desired.tmp"
    with temp.open("w") as handle:
        json.dump(document, handle)
        handle.flush()
        os.fsync(handle.fileno())
    temp.replace(directory / "desired.json")


def credential_assignment(row, directory):
    import jwt

    now = int(time.time())
    installation = os.environ["MT5_MONITOR_INSTALLATION"]
    companies = json.loads(os.environ["MONITOR_SERVER_COMPANIES"])
    claim = {
        "iss": installation,
        "sub": str(uuid5(NAMESPACE_URL, installation + "/" + directory.name)),
        "aud": "mt5-monitor-worker",
        "jti": str(uuid4()),
        "iat": now,
        "exp": now + 30,
        "scope": "credential",
        "login": row["login"],
        "server": row["server"],
        "connection_id": row["id"],
        "epoch": row["epoch"],
    }
    key = Path("/run/secrets/monitor_signer").read_bytes()
    return {
        "worker_id": claim["sub"],
        "history_paused": row.get("history_paused", False),
        "history_until": row.get("history_until"),
        "credential_permit": jwt.encode(claim, key, algorithm="EdDSA"),
        "diagnostic_permit": jwt.encode({**claim, "scope": "diagnostic", "jti": str(uuid4())}, key, algorithm="EdDSA"),
        "login": row["login"],
        "server": row["server"],
        "company": companies[row["server"]],
    }


def reconcile(root, slots, rows, authorize=None):
    requests = {str(UUID(row["id"])): row for row in rows}
    claimed = set()
    vacant = []
    for index in range(1, slots + 1):
        directory = root / f"slot-{index:02d}"
        owner = directory / "owner"
        if not owner.exists():
            vacant.append(directory)
            continue
        cid = str(UUID(owner.read_text()))
        claimed.add(cid)
        row = requests.get(cid)
        extras = authorize(row, directory) if authorize and row and row["desired"] == "RUNNING" else {}
        publish(
            directory,
            {
                **extras,
                "connection_id": cid,
                "epoch": row["epoch"] if row else 1,
                "state": row["desired"] if row else "STOPPED",
            },
        )
    waiting = [row for cid, row in requests.items() if cid not in claimed and row["desired"] == "RUNNING"]
    for row, directory in zip(waiting, vacant, strict=False):
        cid = str(UUID(row["id"]))
        with (directory / "owner").open("x") as handle:
            handle.write(cid)
            handle.flush()
            os.fsync(handle.fileno())
        extras = authorize(row, directory) if authorize else {}
        publish(directory, {**extras, "connection_id": cid, "epoch": row["epoch"], "state": "RUNNING"})
    return max(0, len(waiting) - len(vacant))


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def main():
    root = Path("/assignments")
    slots = int(os.environ["MONITOR_SLOTS"])
    if not 1 <= slots <= 50:
        raise ValueError("Invalid capacity")
    url = os.environ["MONITOR_BACKEND_ORIGIN"].rstrip("/")
    if not url.startswith("https://"):
        raise ValueError("HTTPS origin required")
    opener = urllib.request.build_opener(
        NoRedirect(), urllib.request.HTTPSHandler(context=ssl.create_default_context())
    )
    while True:
        try:
            token = Path("/run/secrets/monitor_reader").read_text().strip()
            request = urllib.request.Request(
                url + "/api/v1/accounts/monitoring", headers={"Authorization": "Bearer " + token}
            )
            with opener.open(request, timeout=5) as response:
                rows = json.load(response)
            print(json.dumps({"waiting_for_capacity": reconcile(root, slots, rows, credential_assignment)}), flush=True)
        except (ValueError, OSError, KeyError, TypeError):
            reconcile(root, slots, [])
            print('{"status":"BACKEND_UNAVAILABLE"}', flush=True)
        time.sleep(5)


if __name__ == "__main__":
    main()
