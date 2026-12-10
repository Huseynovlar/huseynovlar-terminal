"""Assign connections to private slots, using only the installation's read API."""

import json
import os
import ssl
import time
import urllib.request
from collections import Counter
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


def assignment_claim(row, subject, scope):
    now = int(time.time())
    installation = os.environ["MT5_MONITOR_INSTALLATION"]
    return {
        "iss": installation,
        "sub": str(uuid5(NAMESPACE_URL, installation + "/" + subject)),
        "aud": "mt5-monitor-worker",
        "jti": str(uuid4()),
        "iat": now,
        "exp": now + 30,
        "scope": scope,
        "login": row["login"],
        "server": row["server"],
        "connection_id": row["id"],
        "epoch": row["epoch"],
    }


def credential_assignment(row, directory):
    import jwt

    companies = json.loads(os.environ["MONITOR_SERVER_COMPANIES"])
    claim = assignment_claim(row, directory.name, "credential")
    key = Path("/run/secrets/monitor_signer").read_bytes()
    return {
        "worker_id": claim["sub"],
        "history_paused": row.get("history_paused", False),
        "history_until": row.get("history_until"),
        "credential_permit": jwt.encode(claim, key, algorithm="EdDSA"),
        "progress_permit": jwt.encode({**claim, "scope": "progress", "jti": str(uuid4())}, key, algorithm="EdDSA"),
        "diagnostic_permit": jwt.encode({**claim, "scope": "diagnostic", "jti": str(uuid4())}, key, algorithm="EdDSA"),
        "login": row["login"],
        "server": row["server"],
        "company": companies.get(row["server"], ""),
    }


def reconcile(root, slots, rows, authorize=None, report_waiting=None):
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
    overflow = waiting[len(vacant) :]
    if report_waiting:
        for row in overflow:
            if row.get("actual") != "WAITING_CAPACITY":
                report_waiting(row)
                break
    return len(overflow)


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

    def report_waiting(row):
        import jwt

        permit = jwt.encode(
            assignment_claim(row, "manager", "capacity"),
            Path("/run/secrets/monitor_signer").read_bytes(),
            algorithm="EdDSA",
        )
        request = urllib.request.Request(
            url + "/api/v1/internal/mt5-monitor/capacity", data=b"", headers={"Authorization": "Bearer " + permit}
        )
        try:
            with opener.open(request, timeout=3):
                pass
        except OSError:
            print('{"status":"CAPACITY_REPORT_DEFERRED"}', flush=True)

    while True:
        try:
            token = Path("/run/secrets/monitor_reader").read_text().strip()
            request = urllib.request.Request(
                url + "/api/v1/accounts/monitoring", headers={"Authorization": "Bearer " + token}
            )
            with opener.open(request, timeout=5) as response:
                rows = json.load(response)
            alerts = Counter(row["actual"] for row in rows if row["actual"] in {
                "STALE", "SPOOL_FULL", "AUTH_FAILED", "INVESTOR_ACCESS_UNVERIFIED", "IDENTITY_MISMATCH"
            })
            alerts.update(row["history_error"] for row in rows if row.get("history_error"))
            current_ms = int(time.time() * 1000)
            active = [row for row in rows if row["desired"] == "RUNNING"]
            ages = [current_ms - row["captured_at_ms"] for row in active if row.get("captured_at_ms")]
            lag = [current_ms - row["history_until"] * 1000 for row in active if row.get("history_until")]
            print(json.dumps({"metric": "monitor_pool", "at_ms": current_ms, "assigned_capacity": slots,
                              "running_desired": len(active), "oldest_capture_ms": max(ages, default=None),
                              "max_history_lag_ms": max(lag, default=None)}), flush=True)
            if alerts:
                print(json.dumps({"metric": "monitor_alerts", "counts": alerts}), flush=True)
            print(
                json.dumps(
                    {"waiting_for_capacity": reconcile(root, slots, rows, credential_assignment, report_waiting)}
                ),
                flush=True,
            )
        except (ValueError, OSError, KeyError, TypeError):
            reconcile(root, slots, [])
            print('{"status":"BACKEND_UNAVAILABLE"}', flush=True)
        time.sleep(5)


if __name__ == "__main__":
    main()
