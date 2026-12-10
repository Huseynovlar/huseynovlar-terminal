"""Install reviewed, opaque MT5 catalog bytes while the slot's wineserver is stopped."""

import hashlib
import json
import os
import re
import tempfile
from pathlib import Path

REGISTRY = Path("/run/monitor-brokers")
MAX_CATALOG = 16 * 1024 * 1024


def prepare_terminal(assignment, terminal, registry=REGISTRY, on_prepare=None):
    try:
        manifest = json.loads((registry / "registry.json").read_bytes())
        entry = manifest["servers"][assignment["server"]]
        digest = entry["sha256"]
        if (
            manifest["schema_version"] != 1
            or entry["company"] != assignment["company"]
            or entry["adapter"] != "mt5-native-catalog-v1"
            or not re.fullmatch(r"[a-f0-9]{64}", digest)
            or not re.fullmatch(r"[a-f0-9]{64}", entry["terminal_sha256"])
            or not entry["source"].startswith("https://")
            or type(entry["revision"]) is not int
            or entry["revision"] < 1
        ):
            raise ValueError
        with (terminal / "terminal64.exe").open("rb") as exe:
            if hashlib.file_digest(exe, "sha256").hexdigest() != entry["terminal_sha256"]:
                raise ValueError
        with (registry / digest).open("rb") as handle:
            catalog = handle.read(MAX_CATALOG + 1)
        if not 0 < len(catalog) <= MAX_CATALOG or hashlib.sha256(catalog).hexdigest() != digest:
            raise ValueError
    except (KeyError, ValueError, OSError, TypeError, AttributeError) as exc:
        raise ValueError("BROKER_DISCOVERY_FAILED") from exc

    # Wine installations can spell Config and servers.dat with different case.
    def child(directory, name):
        matches = [path for path in directory.iterdir() if path.name.casefold() == name]
        if len(matches) > 1 or any(path.is_symlink() for path in matches):
            raise ValueError("TERMINAL_BOOTSTRAP_FAILED")
        return matches[0] if matches else directory / name

    if on_prepare:
        on_prepare()
    directory = child(terminal, "config")
    directory.mkdir(exist_ok=True)
    target = child(directory, "servers.dat")
    if target.is_file():
        with target.open("rb") as handle:
            if hashlib.file_digest(handle, "sha256").hexdigest() == digest:
                return
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as handle:
        temp = Path(handle.name)
        try:
            handle.write(catalog)
            handle.flush()
            os.fsync(handle.fileno())
            os.replace(temp, target)
        finally:
            temp.unlink(missing_ok=True)
