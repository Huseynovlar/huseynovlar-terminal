"""Publish a reviewed native catalog. Run as the registry owner on the deployment host."""

import argparse
import fcntl
import hashlib
import json
import os
import tempfile
from pathlib import Path
from urllib.parse import urlsplit


def publish(path, payload):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temp = Path(handle.name)
        try:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
            os.chmod(temp, 0o444)
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def register(root, catalog, server, company, source, terminal_sha256):
    import re

    if (catalog.name.lower() != "servers.dat" or catalog.is_symlink() or not catalog.is_file()
            or not re.fullmatch(r"[0-9a-f]{64}", terminal_sha256)
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", server)
            or not company.strip() or not urlsplit(source).hostname or urlsplit(source).scheme != "https"):
        raise ValueError("Expected an original servers.dat, terminal SHA-256 and official HTTPS source")
    with catalog.open("rb") as handle:
        payload = handle.read(16 * 1024 * 1024 + 1)
    if not 0 < len(payload) <= 16 * 1024 * 1024:
        raise ValueError("Unexpected catalog size")
    digest = hashlib.sha256(payload).hexdigest()
    manifest = root / "registry.json"
    with (root / ".publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = json.loads(manifest.read_bytes()) if manifest.exists() else {"schema_version": 1, "servers": {}}
        if data["schema_version"] != 1:
            raise ValueError("Unsupported registry version")
        previous = data["servers"].get(server)
        entry = dict(adapter="mt5-native-catalog-v1", company=company, sha256=digest,
                     terminal_sha256=terminal_sha256, source=source)
        revision = previous["revision"] if previous else 0
        if previous != dict(entry, revision=revision):
            revision += 1
        publish(root / digest, payload)
        data["servers"][server] = dict(entry, revision=revision)
        publish(manifest, json.dumps(data, indent=2, sort_keys=True).encode() + b"\n")
        return revision, digest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--registry", type=Path, required=True)
    parser.add_argument("--catalog", type=Path, required=True)
    for field in ("server", "company", "source", "terminal-sha256"):
        parser.add_argument("--" + field, required=True)
    args = parser.parse_args()
    revision, digest = register(args.registry, args.catalog, args.server, args.company, args.source, args.terminal_sha256)
    print(f"revision={revision} sha256={digest}")
