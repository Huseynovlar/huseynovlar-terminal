"""Selective Deploy (force_full_build=false) end-to-end verification tests.

Exercises the real `deploy/scripts/deploy.sh` and `deploy/docker-compose.yml` against a deterministic
mock `docker`/`curl`/`ip`/`ss` harness covering:
- feeder-only (`be_built=0, fe_built=0`): zero container restarts, existing tags reused;
- backend-only (`be_built=1, fe_built=0`): frontend reused, market-ingest kept on unchanged hash;
- frontend-only (`be_built=0, fe_built=1`): backend & market-ingest reused;
- full build (`be_built=1, fe_built=1`): both images loaded & digest-verified;
- repeated deploy + missing state-file recovery via running container inspection;
- automatic rollback on failed healthcheck;
- pre-flight failure BEFORE `docker compose up` when a local image is missing;
- `docker-compose.yml` selective tag isolation & `pull_policy: never` enforcement.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import stat
import subprocess
import tarfile
from pathlib import Path
from typing import Any

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
DEPLOY_SH = REPO_ROOT / "deploy" / "scripts" / "deploy.sh"
COMPOSE_YML = REPO_ROOT / "deploy" / "docker-compose.yml"
WORKFLOW_YML = REPO_ROOT / ".github" / "workflows" / "deploy-production.yml"
REQUIRED_IMAGE_TAG_OVERRIDE = """\
services:
  frontend:
    labels:
      release-image: "${IMAGE_TAG:?IMAGE_TAG required}"
"""


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_fake_bin(bin_dir: Path, state_file: Path, log_file: Path, *, fail_healthz: bool = False) -> None:
    bin_dir.mkdir(parents=True, exist_ok=True)

    compose_networks = yaml.safe_load(COMPOSE_YML.read_text())["networks"]
    for name, network in compose_networks.items():
        network.setdefault("name", f"huseynovlar-terminal_{name}")

    # Mock `docker` supporting: load, image/container/network inspection, compose config/up/logs
    docker_script = f"""#!/usr/bin/env python3
import hashlib, io, json, os, re, sys, tarfile
from pathlib import Path

STATE = Path({str(state_file)!r})
LOG = Path({str(log_file)!r})

def load_state():
    return json.loads(STATE.read_text(encoding="utf-8"))

def save_state(st):
    STATE.write_text(json.dumps(st, indent=2), encoding="utf-8")

def log_cmd(entry):
    with LOG.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry) + "\\n")

args = sys.argv[1:]
if not args:
    sys.exit(1)

if args[0] == "load":
    tar_path = None
    if "-i" in args:
        tar_path = args[args.index("-i") + 1]
        raw = Path(tar_path).read_bytes()
    else:
        raw = sys.stdin.buffer.read()
    if tar_path and Path(tar_path).name == "native-account.tar":
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r") as image:
            saved, = json.load(image.extractfile("manifest.json"))
            ref, = saved["RepoTags"]
            config = image.extractfile(saved["Config"]).read()
            digest = "sha256:" + hashlib.sha256(config).hexdigest()
            if load_state().get("native_containerd_store"):
                root, = json.load(image.extractfile("index.json"))["manifests"]
                digest = root["digest"]
        meta = {{"ref": ref, "digest": digest}}
    else:
        meta = json.loads(raw.decode("utf-8"))
    st = load_state()
    st["images"][meta["ref"]] = meta["digest"]
    save_state(st)
    log_cmd({{"cmd": "docker_load", "ref": meta["ref"], "digest": meta["digest"]}})
    sys.exit(0)

if args[0] == "image" and len(args) >= 3 and args[1] == "inspect":
    fmt = None
    ref = None
    for a in args[2:]:
        if a.startswith("--format="):
            fmt = a.split("=", 1)[1]
        elif not a.startswith("-"):
            ref = a
    st = load_state()
    if ref not in st["images"]:
        sys.stderr.write(f"Error: No such image: {{ref}}\\n")
        sys.exit(1)
    if fmt == "{{{{.Id}}}}":
        print(st["images"][ref])
    else:
        print(json.dumps([{{"Id": st["images"][ref]}}]))
    sys.exit(0)

if args[0] == "images":
    sys.exit(0)

if args[0] == "run" and args[-3:] == ["-m", "alembic", "heads"]:
    st = load_state()
    assert args[-4] in st["images"].values()
    assert "--network" in args and args[args.index("--network") + 1] == "none"
    assert "--read-only" in args
    log_cmd({{"cmd": "image_alembic_heads", "image": args[-4]}})
    print(st.get("image_alembic_heads", "0019_monitor_native_wss (head)"))
    sys.exit(0)

if args[:2] == ["exec", "terminal-postgres"]:
    key = "alembic_version" if "SELECT version_num" in " ".join(args) else "native_ownership_columns"
    default = "0019_monitor_native_wss" if key == "alembic_version" else 4
    print(load_state().get(key, default))
    sys.exit(0)

if args[0] == "inspect":
    fmt = ""
    target = args[-1]
    for a in args[1:]:
        if a.startswith("--format="):
            fmt = a.split("=", 1)[1]
    st = load_state()
    c = st["containers"].get(target)
    if c is None:
        sys.exit(1)
    if "Config.Image" in fmt:
        print(c["image"])
    elif "State.Health" in fmt:
        print(c.get("health", c["status"]))
    elif "State.Status" in fmt:
        print(c["status"])
    else:
        print(json.dumps([c]))
    sys.exit(0)

if args[0] == "network":
    st = load_state()
    networks = st.get("networks", [])
    if args[1] == "ls":
        print("\\n".join(network["Id"] for network in networks))
    elif args[1] == "inspect" and args[2] != "exness_mt5_ingest":
        if st.get("fail_network_inspect"):
            sys.exit(1)
        print(json.dumps([network for network in networks if network["Id"] in args[2:]]))
    sys.exit(0)

if args[0] == "compose":
    env_tags = {{
        "IMAGE_TAG": os.environ.get("IMAGE_TAG", ""),
        "BACKEND_IMAGE_TAG": os.environ.get("BACKEND_IMAGE_TAG", ""),
        "FRONTEND_IMAGE_TAG": os.environ.get("FRONTEND_IMAGE_TAG", ""),
        "MARKET_INGEST_IMAGE_TAG": os.environ.get("MARKET_INGEST_IMAGE_TAG", ""),
    }}
    be = env_tags["BACKEND_IMAGE_TAG"] or env_tags["IMAGE_TAG"] or "latest"
    fe = env_tags["FRONTEND_IMAGE_TAG"] or env_tags["IMAGE_TAG"] or "latest"
    ing = env_tags["MARKET_INGEST_IMAGE_TAG"] or env_tags["BACKEND_IMAGE_TAG"] or env_tags["IMAGE_TAG"] or "latest"
    resolved = {{
        "frontend": f"huseynovlar-terminal-frontend:{{fe}}",
        "backend": f"huseynovlar-terminal-backend:{{be}}",
        "worker": f"huseynovlar-terminal-backend:{{be}}",
        "freellmapi": f"huseynovlar-terminal-backend:{{be}}",
        "market-ingest": f"huseynovlar-terminal-backend:{{ing}}",
    }}
    if "config" in args:
        compose_files = [Path(args[i + 1]) for i, arg in enumerate(args) if arg == "-f"]
        for override in compose_files[1:]:
            required = re.findall(r"[$][{{]([A-Z_]+):[?]", override.read_text())
            if any(not os.environ.get(variable) for variable in required):
                print("fake Compose stdout: private override value")
                sys.stderr.write("fake Compose stderr: private interpolation error\\n")
                sys.exit(1)
            if required:
                log_cmd({{"cmd": "compose_config", "candidate": compose_files[0].parent != override.parent,
                         "env": env_tags}})
        if "--format" in args and "json" in args:
            out = {{
                "networks": {compose_networks!r},
                "services": {{
                    svc: {{"image": img, "pull_policy": "never"}}
                    for svc, img in resolved.items()
                }}
            }}
            out["services"]["backend"]["environment"] = load_state().get("backend_environment", {{}})
            print(json.dumps(out))
        sys.exit(0)
    if "up" in args:
        st = load_state()
        scoped = args[-1] if "--no-deps" in args else None
        for svc, img in resolved.items():
            if img not in st["images"]:
                sys.stderr.write(f"ERROR: pull_policy=never and local image missing: {{img}}\\n")
                sys.exit(1)
        recreated = []
        cmap = {{
            "frontend": "terminal-frontend",
            "backend": "terminal-backend",
            "worker": "terminal-worker",
            "freellmapi": "terminal-freellmapi",
            "market-ingest": "terminal-market-ingest",
        }}
        for svc, cname in cmap.items():
            if scoped and svc != scoped:
                continue
            prev_img = st["containers"].get(cname, {{}}).get("image")
            if prev_img != resolved[svc]:
                recreated.append(cname)
                st["containers"][cname] = {{"status": "running", "health": "healthy", "image": resolved[svc]}}
        save_state(st)
        log_cmd({{"cmd": "compose_up", "env": env_tags, "resolved": resolved, "recreated": recreated, "args": args}})
        if scoped and resolved[scoped] == st.get("fail_r4_image"):
            sys.exit(1)
        sys.exit(0)
    if "logs" in args:
        sys.exit(0)
sys.exit(0)
"""
    docker_bin = bin_dir / "docker"
    docker_bin.write_text(docker_script, encoding="utf-8")
    docker_bin.chmod(0o755)

    curl_rc = "1" if fail_healthz else "0"
    curl_bin = bin_dir / "curl"
    curl_bin.write_text(
        f"#!/usr/bin/env bash\n"
        f"if [ {curl_rc} -ne 0 ]; then exit 1; fi\n"
        f"printf '{{\"connected\":true}}\\n'\n",
        encoding="utf-8",
    )
    curl_bin.chmod(0o755)

    ip_bin = bin_dir / "ip"
    ip_bin.write_text(
        "#!/usr/bin/env python3\n"
        "import json, sys\n"
        "from pathlib import Path\n"
        "if sys.argv[1:] == ['-j', '-4', 'route', 'show', 'table', 'all']:\n"
        f"    print(json.dumps(json.loads(Path({str(state_file)!r}).read_text()).get('routes', [])))\n"
        "else:\n"
        "    print('2: wt0    inet 100.104.165.77/16 scope global wt0')\n",
        encoding="utf-8",
    )
    ip_bin.chmod(0o755)

    ss_bin = bin_dir / "ss"
    ss_bin.write_text(
        "#!/usr/bin/env bash\n"
        "echo 'LISTEN 0 2048 100.104.165.77:8000 0.0.0.0:*'\n"
        "echo 'LISTEN 0 2048 100.104.165.77:8001 0.0.0.0:*'\n",
        encoding="utf-8",
    )
    ss_bin.chmod(0o755)


def _build_release_tgz(
    *,
    tag: str,
    commit_sha: str,
    commit_epoch: int,
    deploy_script_bytes: bytes,
    compose_bytes: bytes,
    be_built: bool,
    fe_built: bool,
    include_feeder: bool = False,
    native_candidate: str | None = None,
    native_tag: str | None = None,
    native_only: bool = False,
    r4_application: bool = False,
    market_ingest_hash: str = "ingesthash-v1\n",
) -> bytes:
    files: dict[str, bytes] = {
        "docker-compose.yml": compose_bytes,
        "deploy.sh": deploy_script_bytes,
        "market_ingest.sha256": market_ingest_hash.encode("utf-8"),
    }
    be_digest = None
    fe_digest = None
    if be_built:
        be_digest = "sha256:" + _sha256_bytes(f"be:{tag}".encode())
        files["backend.tar"] = json.dumps(
            {"ref": f"huseynovlar-terminal-backend:{tag}", "digest": be_digest}
        ).encode("utf-8")
    if fe_built:
        fe_digest = "sha256:" + _sha256_bytes(f"fe:{tag}".encode())
        files["frontend.tar"] = json.dumps(
            {"ref": f"huseynovlar-terminal-frontend:{tag}", "digest": fe_digest}
        ).encode("utf-8")

    deploy_sha = _sha256_bytes(deploy_script_bytes)
    manifest = {
        "tag": tag,
        "commit_sha": commit_sha,
        "commit_epoch": commit_epoch,
        "force_deploy": False,
        "deploy_script_sha256": deploy_sha,
        "components": {
            "backend": {"built": be_built, "digest": be_digest},
            "frontend": {"built": fe_built, "digest": fe_digest},
            "mt5_feeder": {"included": include_feeder},
        },
    }
    if native_only:
        manifest.pop("deploy_script_sha256")
        manifest["delivery"] = "native-account-only"
        manifest["components"] = {}
        if native_candidate != "core-content":
            files.clear()
    if r4_application:
        manifest.pop("deploy_script_sha256")
        manifest["delivery"] = "r4-application"
        manifest["components"].pop("mt5_feeder")
        files = {name: data for name, data in files.items() if name in ("backend.tar", "frontend.tar")}
    if native_candidate:
        candidate_tag = native_tag or tag
        native_ref = f"huseynovlar-native-account:{candidate_tag}"
        architecture = "arm64" if native_candidate == "wrong-platform" else "amd64"
        config = json.dumps({"architecture": architecture, "os": "linux"}).encode()
        config_digest = "sha256:" + _sha256_bytes(config)
        saved_ref = native_ref if native_candidate != "wrong-image" else f"huseynovlar-terminal-backend:{tag}"
        image_digest = config_digest
        config_path = "config.json"
        image_files: dict[str, bytes] = {}
        if native_candidate.startswith("oci-"):
            config_path = "blobs/sha256/" + _sha256_bytes(config)
            oci_config_digest = "sha256:" + "f" * 64 if native_candidate == "oci-wrong-config" else config_digest
            platform_manifest = json.dumps({
                "config": {"digest": oci_config_digest, "size": len(config)}, "layers": [],
            }).encode()
            platform_hash = _sha256_bytes(platform_manifest)
            root_document = json.dumps({"manifests": [
                {"platform": {"os": "linux", "architecture": "amd64"},
                 "digest": "sha256:" + platform_hash, "size": len(platform_manifest)},
                {"platform": {"os": "unknown", "architecture": "unknown"},
                 "annotations": {"vnd.docker.reference.type": "attestation-manifest"}},
            ]}).encode()
            root_hash = _sha256_bytes(root_document)
            image_digest = "sha256:" + root_hash
            image_files[f"blobs/sha256/{platform_hash}"] = platform_manifest
            image_files[f"blobs/sha256/{root_hash}"] = root_document
            if native_candidate == "oci-wrong-index":
                image_files[f"blobs/sha256/{root_hash}"] += b" "
            image_files["index.json"] = json.dumps({"manifests": [
                {"digest": image_digest, "size": len(root_document), "annotations": {
                    "io.containerd.image.name": f"docker.io/library/{native_ref}",
                    "org.opencontainers.image.ref.name": candidate_tag,
                }},
            ]}).encode()
        image_files["manifest.json"] = json.dumps([
            {"Config": config_path, "RepoTags": [saved_ref], "Layers": []},
        ]).encode()
        image_files[config_path] = config
        image_tar = io.BytesIO()
        with tarfile.open(fileobj=image_tar, mode="w") as image:
            for name, data in image_files.items():
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                image.addfile(entry, io.BytesIO(data))
        files["native-account.tar"] = image_tar.getvalue()
        directory = REPO_ROOT / "deploy" / "mt5-native-account"
        files["native-account.compose.yml"] = (directory / "compose.yml").read_bytes()
        files["native-account.existing-terminal.yml"] = (directory / "compose.existing-terminal.yml").read_bytes()
        if native_candidate != "undeclared":
            archive_sha = "0" * 64 if native_candidate == "wrong-archive" else _sha256_bytes(image_tar.getvalue())
            manifest["components"]["native_account"] = {
                "image": native_ref, "digest": image_digest,
                "archive_sha256": archive_sha,
                "enabled": native_candidate == "enabled",
            }
    files["release-manifest.json"] = json.dumps(manifest, indent=2).encode("utf-8")

    if include_feeder:
        files["deploy-feeder.sh"] = (
            b"#!/usr/bin/env bash\necho \"FEEDER_DEPLOYED:$3\"\n"
        )
        files["mt5_feeder.commit_sha"] = f"{commit_sha}\n".encode()
        files["mt5_feeder.sha256"] = f"{_sha256_bytes(b'feeder-py')}  ./feeder.py\n".encode()

    sums_lines = [f"{_sha256_bytes(files[name])}  {name}" for name in sorted(files.keys())]
    files["SHA256SUMS"] = ("\n".join(sums_lines) + "\n").encode("utf-8")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, data in files.items():
            ti = tarfile.TarInfo(name=name)
            ti.size = len(data)
            ti.mode = 0o644
            tf.addfile(ti, io.BytesIO(data))
        if include_feeder:
            dir_ti = tarfile.TarInfo(name="mt5_feeder")
            dir_ti.type = tarfile.DIRTYPE
            dir_ti.mode = 0o755
            tf.addfile(dir_ti)
            f_data = b"feeder-py"
            f_ti = tarfile.TarInfo(name="mt5_feeder/feeder.py")
            f_ti.size = len(f_data)
            f_ti.mode = 0o644
            tf.addfile(f_ti, io.BytesIO(f_data))
    return buf.getvalue()


def _setup_vps_harness(tmp_path: Path, *, fail_healthz: bool = False) -> dict[str, Any]:
    base_dir = tmp_path / "opt_terminal"
    base_dir.mkdir(parents=True)
    (base_dir / ".env").write_text(
        "BACKEND_PRIVATE_BIND_IP=100.104.165.77\nFRONTEND_LOCAL_PORT=18443\n",
        encoding="utf-8",
    )
    compose_bytes = COMPOSE_YML.read_bytes()
    (base_dir / "docker-compose.yml").write_bytes(compose_bytes)

    prev_tag = "aaaa11111111"
    (base_dir / "current_tag").write_text(f"{prev_tag}\n", encoding="utf-8")
    (base_dir / "backend_tag").write_text(f"{prev_tag}\n", encoding="utf-8")
    (base_dir / "frontend_tag").write_text(f"{prev_tag}\n", encoding="utf-8")
    (base_dir / "market_ingest_tag").write_text(f"{prev_tag}\n", encoding="utf-8")
    (base_dir / "market_ingest.sha256").write_text("ingesthash-v1\n", encoding="utf-8")
    (base_dir / "current_commit_epoch").write_text("1700000000\n", encoding="utf-8")

    state_file = tmp_path / "docker_state.json"
    log_file = tmp_path / "docker_log.jsonl"
    state = {
        "images": {
            f"huseynovlar-terminal-backend:{prev_tag}": "sha256:" + "1" * 64,
            f"huseynovlar-terminal-frontend:{prev_tag}": "sha256:" + "2" * 64,
        },
        "containers": {
            "terminal-frontend": {
                "status": "running",
                "health": "healthy",
                "image": f"huseynovlar-terminal-frontend:{prev_tag}",
            },
            "terminal-backend": {
                "status": "running",
                "health": "healthy",
                "image": f"huseynovlar-terminal-backend:{prev_tag}",
            },
            "terminal-worker": {
                "status": "running",
                "health": "healthy",
                "image": f"huseynovlar-terminal-backend:{prev_tag}",
            },
            "terminal-freellmapi": {
                "status": "running",
                "health": "healthy",
                "image": f"huseynovlar-terminal-backend:{prev_tag}",
            },
            "terminal-market-ingest": {
                "status": "running",
                "health": "healthy",
                "image": f"huseynovlar-terminal-backend:{prev_tag}",
            },
            "terminal-postgres": {"status": "running", "health": "healthy", "image": "postgres:16-alpine"},
            "terminal-redis": {"status": "running", "health": "healthy", "image": "redis:7-alpine"},
            "terminal-docker-proxy": {
                "status": "running",
                "health": "healthy",
                "image": "tecnativa/docker-socket-proxy:0.3.0",
            },
        },
    }
    state_file.write_text(json.dumps(state, indent=2), encoding="utf-8")

    bin_dir = tmp_path / "bin"
    _make_fake_bin(bin_dir, state_file, log_file, fail_healthz=fail_healthz)

    # Point BASE in a temp copy of deploy.sh to base_dir without altering repo deploy.sh
    test_deploy = tmp_path / "deploy.sh"
    src = DEPLOY_SH.read_text(encoding="utf-8")
    assert "BASE=/opt/huseynovlar-terminal" in src
    patched = src.replace("BASE=/opt/huseynovlar-terminal", f"BASE={base_dir}", 1)
    test_deploy.write_text(patched, encoding="utf-8")
    test_deploy.chmod(stat.S_IRWXU)

    return {
        "base_dir": base_dir,
        "bin_dir": bin_dir,
        "state_file": state_file,
        "log_file": log_file,
        "deploy_sh": test_deploy,
        "deploy_bytes": patched.encode("utf-8"),
        "compose_bytes": compose_bytes,
        "prev_tag": prev_tag,
    }


def _run_deploy(harness: dict[str, Any], tag: str, tgz: bytes) -> subprocess.CompletedProcess[bytes]:
    env = dict(os.environ)
    for key in ("IMAGE_TAG", "BACKEND_IMAGE_TAG", "FRONTEND_IMAGE_TAG", "MARKET_INGEST_IMAGE_TAG"):
        env.pop(key, None)
    env["PATH"] = f"{harness['bin_dir']}:{env.get('PATH', '')}"
    env["SSH_ORIGINAL_COMMAND"] = tag
    return subprocess.run(
        ["bash", str(harness["deploy_sh"])],
        input=tgz,
        capture_output=True,
        env=env,
        check=False,
    )


def _read_logs(log_file: Path) -> list[dict[str, Any]]:
    if not log_file.is_file():
        return []
    return [json.loads(ln) for ln in log_file.read_text(encoding="utf-8").splitlines() if ln.strip()]


@pytest.mark.parametrize("candidate", ["disabled", "enabled", "wrong-image", "undeclared", "pending-schema"])
def test_native_release_is_staged_disabled_or_refused(tmp_path, candidate):
    h = _setup_vps_harness(tmp_path)
    if candidate == "pending-schema":
        state = json.loads(h["state_file"].read_text()) | {"native_ownership_columns": 0}
        h["state_file"].write_text(json.dumps(state))
    protocol = _run_deploy(h, "native-account-capabilities-v1", b"")
    assert protocol.returncode == 0 and protocol.stdout == b"native-account-stage-v1\n"
    tag = "bbbb22222222"
    tgz = _build_release_tgz(
        tag=tag, commit_sha=tag + "0" * 28, commit_epoch=1700000100,
        deploy_script_bytes=h["deploy_bytes"], compose_bytes=h["compose_bytes"],
        be_built=False, fe_built=False, native_candidate=candidate,
    )
    result = _run_deploy(h, tag, tgz)
    staged = h["base_dir"] / "native-account-releases" / tag
    if candidate != "disabled":
        assert result.returncode != 0
        expected = b"migration 0016" if candidate == "pending-schema" else b"Native Account Gateway"
        assert expected in result.stderr
        assert not staged.exists() and _read_logs(h["log_file"]) == []
        return
    assert result.returncode == 0, result.stderr.decode()
    assert (staged / "compose.yml").is_file() and (staged / "compose.existing-terminal.yml").is_file()
    assert "compose.existing-terminal.yml" in (staged / "SHA256SUMS").read_text()
    assert _run_deploy(h, tag, tgz).returncode == 0
    entries = _read_logs(h["log_file"])
    assert [entry["ref"] for entry in entries if entry["cmd"] == "docker_load"] == [
        f"huseynovlar-native-account:{tag}",
    ]
    assert all(not entry["recreated"] and "gateway" not in entry["args"]
               for entry in entries if entry["cmd"] == "compose_up")


@pytest.mark.parametrize(
    ("candidate", "command", "error"),
    [
        ("disabled", "stage-native-account", None),
        ("disabled", "", b"Use the Native-only receiver command"),
        ("enabled", "stage-native-account", b"explicitly disabled"),
        ("core-content", "stage-native-account", b"Unexpected or duplicate member"),
        ("wrong-archive", "stage-native-account", b"archive SHA-256 differs"),
        ("wrong-platform", "stage-native-account", b"image archive failed validation"),
        ("oci-classic", "stage-native-account", None),
        ("oci-containerd", "stage-native-account", None),
        ("oci-wrong-config", "stage-native-account", b"image archive failed validation"),
        ("oci-wrong-index", "stage-native-account", b"image archive failed validation"),
    ],
)
def test_native_only_receiver_preserves_terminal_state(tmp_path, candidate, command, error):
    h = _setup_vps_harness(tmp_path)
    base = h["base_dir"]
    state = json.loads(h["state_file"].read_text()) | {"native_ownership_columns": 0}
    state["native_containerd_store"] = candidate == "oci-containerd"
    h["state_file"].write_text(json.dumps(state))
    core_files = {path: path.read_bytes() for path in base.iterdir() if path.is_file()}
    assert core_files and state["containers"]

    protocol = _run_deploy(h, "native-account-capabilities-v3", b"")
    assert protocol.returncode == 0 and protocol.stdout == b"native-account-stage-v3\n"
    assert _read_logs(h["log_file"]) == []

    tag = "bbbb22222222"
    tgz = _build_release_tgz(
        tag=tag, commit_sha=tag + "0" * 28, commit_epoch=1700000100,
        deploy_script_bytes=h["deploy_bytes"], compose_bytes=h["compose_bytes"],
        be_built=False, fe_built=False, native_candidate=candidate, native_only=True,
    )
    request = f"{command} {tag}" if command else tag
    result = _run_deploy(h, request, tgz)
    staged = base / "native-account-releases" / tag
    if error:
        assert result.returncode != 0
        assert error in result.stderr
        assert not staged.exists()
        assert _read_logs(h["log_file"]) == []
    else:
        assert result.returncode == 0, result.stderr.decode()
        component = json.loads((staged / "release-manifest.json").read_bytes())["components"]["native_account"]
        installed_id = (staged / "installed-image-id").read_text().strip()
        if candidate == "oci-classic":
            assert installed_id != component["digest"]
        else:
            assert installed_id == component["digest"]
        assert installed_id == json.loads(h["state_file"].read_text())["images"][component["image"]]
        receipt = (
            f"Native-only receipt: image={component['image']} digest={component['digest']} "
            f"enabled=false terminal_services=untouched path={staged}"
        )
        assert receipt in result.stdout.decode().splitlines()
        retry = _run_deploy(h, request, tgz)
        assert retry.returncode == 0, retry.stderr.decode()
        assert receipt in retry.stdout.decode().splitlines()
        entries = _read_logs(h["log_file"])
        assert [(entry["cmd"], entry.get("ref")) for entry in entries] == [
            ("docker_load", f"huseynovlar-native-account:{tag}"),
        ]
    assert json.loads(h["state_file"].read_text())["containers"] == state["containers"]
    assert {path: path.read_bytes() for path in core_files} == core_files


def test_native_only_receiver_stages_two_attempts_of_same_sha(tmp_path):
    h = _setup_vps_harness(tmp_path)
    release_root = h["base_dir"] / "native-account-releases"
    commit = "abcd" * 10
    capability = _run_deploy(h, "native-account-capabilities-v4", b"")
    assert capability.returncode == 0 and capability.stdout == b"native-account-stage-v4\n"
    for attempt, format_kind in enumerate(("oci-classic", "oci-containerd"), start=1):
        tag = f"{commit[:12]}-321-{attempt}"
        payload = _build_release_tgz(
            tag=tag, commit_sha=commit, commit_epoch=1700000100,
            deploy_script_bytes=h["deploy_bytes"], compose_bytes=h["compose_bytes"],
            be_built=False, fe_built=False, native_candidate=format_kind, native_only=True,
        )
        for _ in range(2):
            result = _run_deploy(h, f"stage-native-account {tag}", payload)
            assert result.returncode == 0, result.stderr.decode()
            assert b"enabled=false terminal_services=untouched" in result.stdout
        assert (release_root / tag / "installed-image-id").is_file()
    assert len(list(release_root.iterdir())) == 2
    assert [entry["cmd"] for entry in _read_logs(h["log_file"])] == ["docker_load", "docker_load"]


def test_terminal_release_can_attach_an_independently_tagged_candidate(tmp_path):
    h = _setup_vps_harness(tmp_path)
    tag = "bbbb22222222"
    candidate = f"{tag}-321-2"
    payload = _build_release_tgz(
        tag=tag, commit_sha=tag + "0" * 28, commit_epoch=1700000100,
        deploy_script_bytes=h["deploy_bytes"], compose_bytes=h["compose_bytes"],
        be_built=False, fe_built=False, native_candidate="oci-classic", native_tag=candidate,
    )
    result = _run_deploy(h, tag, payload)
    assert result.returncode == 0, result.stderr.decode()
    assert (h["base_dir"] / "native-account-releases" / candidate / "installed-image-id").is_file()
    assert [entry["ref"] for entry in _read_logs(h["log_file"]) if entry["cmd"] == "docker_load"] == [
        f"huseynovlar-native-account:{candidate}",
    ]


def _docker_network(name: str, subnet: str) -> dict[str, Any]:
    return {
        "Id": "1" * 64,
        "Name": name,
        "Driver": "bridge",
        "Internal": False,
        "IPAM": {"Config": [{"Subnet": subnet, "Gateway": "10.247.30.1"}]},
    }


@pytest.mark.parametrize(
    ("state_updates", "expected_error"),
    [
        (
            {"networks": [_docker_network("another-project", "10.247.0.0/16")]},
            "overlaps Docker network another-project 10.247.0.0/16",
        ),
        (
            {"networks": [_docker_network("huseynovlar-terminal_panel_edge", "10.247.30.0/29")]},
            "existing Docker network huseynovlar-terminal_panel_edge does not match",
        ),
        (
            {"routes": [{"dst": "10.247.30.11", "dev": "wt0"}]},
            "overlaps host route 10.247.30.11/32 on wt0",
        ),
        (
            {
                "fail_network_inspect": True,
                "networks": [_docker_network("mt5-monitoring-gateway_slot-01", "172.30.0.0/16")],
            },
            "could not read Docker network inventory",
        ),
    ],
)
def test_proxy_network_preflight_blocks_release_before_mutations(tmp_path, state_updates, expected_error):
    h = _setup_vps_harness(tmp_path)
    state = json.loads(h["state_file"].read_text()) | state_updates
    h["state_file"].write_text(json.dumps(state))
    live_compose = h["base_dir"] / "docker-compose.yml"
    live_compose.write_text("# active production Compose\n")
    tag = "bbbb22222222"
    tgz = _build_release_tgz(
        tag=tag,
        commit_sha=tag + "0" * 28,
        commit_epoch=1700000100,
        deploy_script_bytes=h["deploy_bytes"],
        compose_bytes=h["compose_bytes"],
        be_built=True,
        fe_built=True,
    )
    proc = _run_deploy(h, tag, tgz)
    assert proc.returncode != 0
    assert expected_error in proc.stderr.decode()
    assert live_compose.read_text() == "# active production Compose\n"
    assert (h["base_dir"] / "current_tag").read_text().strip() == h["prev_tag"]
    assert _read_logs(h["log_file"]) == []


@pytest.mark.parametrize(("be_built", "fe_built"), [(True, True), (True, False), (False, True)])
def test_ssh_preflight_supplies_selective_tags_to_required_image_tag_override(tmp_path, be_built, fe_built):
    h = _setup_vps_harness(tmp_path)
    (h["base_dir"] / "docker-compose.override.yml").write_text(REQUIRED_IMAGE_TAG_OVERRIDE)
    tag = "bbbb22222222"
    tgz = _build_release_tgz(
        tag=tag,
        commit_sha=tag + "0" * 28,
        commit_epoch=1700000100,
        deploy_script_bytes=h["deploy_bytes"],
        compose_bytes=h["compose_bytes"],
        be_built=be_built,
        fe_built=fe_built,
    )
    proc = _run_deploy(h, tag, tgz)
    assert proc.returncode == 0, proc.stderr.decode()
    logs = _read_logs(h["log_file"])
    backend = tag if be_built else h["prev_tag"]
    expected_env = {
        "IMAGE_TAG": backend,
        "BACKEND_IMAGE_TAG": backend,
        "FRONTEND_IMAGE_TAG": tag if fe_built else h["prev_tag"],
        "MARKET_INGEST_IMAGE_TAG": h["prev_tag"],
    }
    assert logs[0] == {"cmd": "compose_config", "candidate": True, "env": expected_env}
    assert [entry for entry in logs if entry["cmd"] == "compose_config"] == [
        logs[0], {"cmd": "compose_config", "candidate": False, "env": expected_env},
    ]
    [up] = [entry for entry in logs if entry["cmd"] == "compose_up"]
    assert up["env"] == expected_env
    assert "terminal-market-ingest" not in up["recreated"]


def test_ssh_preflight_hides_failed_compose_output(tmp_path, monkeypatch):
    h = _setup_vps_harness(tmp_path)
    monkeypatch.delenv("FIXTURE_MISSING_OVERRIDE", raising=False)
    (h["base_dir"] / "docker-compose.override.yml").write_text(
        REQUIRED_IMAGE_TAG_OVERRIDE + '      fixture: "${FIXTURE_MISSING_OVERRIDE:?required}"\n'
    )
    tag = "bbbb22222222"
    tgz = _build_release_tgz(
        tag=tag,
        commit_sha=tag + "0" * 28,
        commit_epoch=1700000100,
        deploy_script_bytes=h["deploy_bytes"],
        compose_bytes=h["compose_bytes"],
        be_built=True,
        fe_built=True,
    )
    proc = _run_deploy(h, tag, tgz)
    assert proc.returncode != 0
    assert b"Proxy network preflight could not read candidate Compose" in proc.stderr
    assert b"fake Compose" not in proc.stdout + proc.stderr
    assert _read_logs(h["log_file"]) == []
    assert (h["base_dir"] / "current_tag").read_text().strip() == h["prev_tag"]


def test_proxy_network_preflight_reuses_only_its_bridge_and_allows_gateway_slot(tmp_path, monkeypatch):
    h = _setup_vps_harness(tmp_path)
    state = json.loads(h["state_file"].read_text())
    edge = _docker_network("huseynovlar-terminal_panel_edge", "10.247.30.0/29")
    edge["Labels"] = {
        "com.docker.compose.project": "huseynovlar-terminal",
        "com.docker.compose.network": "panel_edge",
    }
    slot = _docker_network("mt5-monitoring-gateway_slot-01", "172.30.0.0/16")
    slot["Id"] = "2" * 64
    state["networks"] = [edge, slot]
    bridge = f"br-{edge['Id'][:12]}"
    state["routes"] = [
        {"dst": "default", "dev": "eth0"},
        {"dst": "10.247.30.0/29", "dev": bridge, "protocol": "kernel"},
        {"dst": "10.247.30.1", "dev": bridge, "protocol": "kernel", "table": "local"},
        {"dst": "172.30.0.0/16", "dev": "br-slot", "protocol": "kernel"},
    ]
    h["state_file"].write_text(json.dumps(state))
    monkeypatch.setenv("PATH", f"{h['bin_dir']}:{os.environ['PATH']}")
    monkeypatch.delenv("SSH_ORIGINAL_COMMAND", raising=False)
    proc = subprocess.run(
        ["bash", str(h["deploy_sh"]), "--check-proxy-networks", str(COMPOSE_YML)],
        capture_output=True, text=True, check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert "huseynovlar-terminal_panel_edge 10.247.30.0/29" in proc.stdout
    assert "huseynovlar-terminal_panel_proxy 10.247.30.8/29" in proc.stdout
    assert _read_logs(h["log_file"]) == []


def test_compose_and_workflow_selective_tag_isolation_and_pull_policy() -> None:
    # 1. Bash syntax check on deploy.sh
    res = subprocess.run(["bash", "-n", str(DEPLOY_SH)], capture_output=True, text=True, check=False)
    assert res.returncode == 0, res.stderr

    # 2. Parse docker-compose.yml and verify every local-only service has pull_policy: never
    compose_cfg = yaml.safe_load(COMPOSE_YML.read_text(encoding="utf-8"))
    svcs = compose_cfg["services"]
    for svc in ("frontend", "backend", "market-ingest", "worker", "freellmapi"):
        assert svcs[svc].get("pull_policy") == "never", f"{svc} must set pull_policy: never"
    assert "${FRONTEND_IMAGE_TAG:-${IMAGE_TAG:-latest}}" in svcs["frontend"]["image"]
    assert "${BACKEND_IMAGE_TAG:-${IMAGE_TAG:-latest}}" in svcs["backend"]["image"]
    assert "${MARKET_INGEST_IMAGE_TAG:-${BACKEND_IMAGE_TAG:-${IMAGE_TAG:-latest}}}" in svcs["market-ingest"]["image"]

    # 3. Parse workflow YAML cleanly and verify selective compose check gate exists
    wf_text = WORKFLOW_YML.read_text(encoding="utf-8")
    yaml.safe_load(wf_text)
    assert "pull_policy" in wf_text
    assert "BACKEND_IMAGE_TAG=" in wf_text
    assert "FRONTEND_IMAGE_TAG=" in wf_text


@pytest.mark.parametrize(
    ("event", "ref", "reviewed_sha", "force", "valid"),
    [
        ("workflow_dispatch", "refs/heads/main", "a" * 40, "false", True),
        ("workflow_dispatch", "refs/heads/main", "b" * 40, "false", False),
        ("workflow_dispatch", "refs/heads/main", "a" * 40, "true", False),
        ("workflow_dispatch", "refs/heads/dev", "a" * 40, "false", False),
        ("push", "refs/heads/main", "a" * 40, "false", False),
    ],
)
def test_r4_workflow_requires_manual_exact_main_sha(tmp_path, event, ref, reviewed_sha, force, valid):
    workflow = yaml.safe_load(WORKFLOW_YML.read_text())
    plan = next(step["run"] for step in workflow["jobs"]["plan"]["steps"] if step.get("id") == "changes")
    outputs = tmp_path / "outputs"
    result = subprocess.run(
        ["bash", "-c", plan], capture_output=True, check=False, env={
            **os.environ, "GITHUB_EVENT_NAME": event, "GITHUB_REF": ref, "GITHUB_SHA": "a" * 40,
            "GITHUB_OUTPUT": str(outputs), "NATIVE_ACCOUNT_ONLY": "false",
            "R4_APPLICATION_SHA": reviewed_sha, "FORCE_FULL": force,
        },
    )
    assert (result.returncode == 0) == valid, result.stderr
    if valid:
        assert dict(line.split("=") for line in outputs.read_text().splitlines()) == {
            "r4_application": "true", "build_backend": "true", "build_frontend": "true",
            "build_native_account": "false", "deploy_feeder": "false", "changed_summary": "r4_application_only",
        }
    else:
        assert not outputs.exists()


@pytest.mark.parametrize("case", [
    "apply", "stage7", "schema", "intermediate", "older_image", "newer_image", "multiple_heads",
    "real", "financial", "trusted_demo", "trusted_real", "feeder", "backend_rollback", "frontend_rollback",
])
def test_r4_receiver_limits_rollout_and_rollback_to_ordered_app_services(tmp_path, case):
    h = _setup_vps_harness(tmp_path)
    tag = "bbbb22222222"
    state = json.loads(h["state_file"].read_text())
    if case == "schema":
        state["alembic_version"] = "0018_monitor_native_reports"
    if case == "intermediate":
        state["alembic_version"] = "0020_equity_snapshot_margin"
    if case in ("stage7", "older_image", "backend_rollback", "frontend_rollback"):
        state["alembic_version"] = "0021_native_ledger_enrollment"
    if case in ("stage7", "newer_image", "backend_rollback", "frontend_rollback"):
        state["image_alembic_heads"] = "0021_native_ledger_enrollment (head)"
    if case == "multiple_heads":
        state["image_alembic_heads"] = "0019_monitor_native_wss (head)\nunexpected (head)"
    if case in ("real", "financial"):
        state["backend_environment"] = {f"MT5_MONITOR_NATIVE_{case.upper()}_ENABLED": "true"}
    if case in ("trusted_demo", "trusted_real"):
        state["backend_environment"] = {f"MT5_MONITOR_{case.upper()}_ENABLED": "true"}
    if case.endswith("_rollback"):
        service = case.split("_")[0]
        state["fail_r4_image"] = f"huseynovlar-terminal-{service}:{tag}"
    h["state_file"].write_text(json.dumps(state))
    tgz = _build_release_tgz(
        tag=tag, commit_sha=tag + "0" * 28, commit_epoch=1700000100,
        deploy_script_bytes=h["deploy_bytes"], compose_bytes=h["compose_bytes"],
        be_built=True, fe_built=True, r4_application=True, include_feeder=case == "feeder",
    )
    result = _run_deploy(h, f"apply-r4-application {tag}", tgz)
    success = case in ("apply", "stage7")
    assert (result.returncode == 0) == success, result.stderr
    assert (h["base_dir"] / "docker-compose.yml").read_bytes() == h["compose_bytes"]
    events = _read_logs(h["log_file"])
    ups = [event for event in events if event["cmd"] == "compose_up"]
    assert all("--no-deps" in up["args"] and "--remove-orphans" not in up["args"] for up in ups)
    if success:
        assert [up["args"][-1] for up in ups] == ["backend", "frontend"]
        assert b"scope=backend,frontend native=untouched" in result.stdout
    elif case == "frontend_rollback":
        assert [up["args"][-1] for up in ups] == ["backend", "frontend", "backend", "frontend"]
        assert all(up["env"]["BACKEND_IMAGE_TAG"] == h["prev_tag"] for up in ups[-2:])
    elif case == "backend_rollback":
        assert [up["args"][-1] for up in ups] == ["backend", "backend", "frontend"]
        assert all(up["env"]["BACKEND_IMAGE_TAG"] == h["prev_tag"] for up in ups[-2:])
    else:
        assert not ups
    if case in ("schema", "intermediate", "feeder"):
        assert not events
    if case in ("stage7", "older_image", "newer_image", "multiple_heads"):
        assert any(event["cmd"] == "image_alembic_heads" for event in events)
    expected = tag if success else h["prev_tag"]
    assert (h["base_dir"] / "backend_tag").read_text().strip() == expected
    assert (h["base_dir"] / "frontend_tag").read_text().strip() == expected
    assert (h["base_dir"] / "market_ingest_tag").read_text().strip() == h["prev_tag"]
    updated = json.loads(h["state_file"].read_text())["containers"]
    for name, container in state["containers"].items():
        if name not in ("terminal-backend", "terminal-frontend") or not success:
            assert updated[name] == container


def test_selective_deploy_feeder_only_zero_restarts(tmp_path: Path) -> None:
    h = _setup_vps_harness(tmp_path)
    tag = "bbbb22222222"
    tgz = _build_release_tgz(
        tag=tag,
        commit_sha=tag + "0" * 28,
        commit_epoch=1700000100,
        deploy_script_bytes=h["deploy_bytes"],
        compose_bytes=h["compose_bytes"],
        be_built=False,
        fe_built=False,
        include_feeder=True,
    )
    proc = _run_deploy(h, tag, tgz)
    assert proc.returncode == 0, proc.stderr.decode()
    out = proc.stdout.decode()
    assert "skipping docker compose up (zero container restarts)" in out
    assert f"FEEDER_DEPLOYED:{tag}" in out

    # Zero `docker compose up` invocations and zero container recreations!
    logs = _read_logs(h["log_file"])
    assert [e for e in logs if e["cmd"] == "compose_up"] == []
    assert (h["base_dir"] / "current_tag").read_text().strip() == tag
    assert (h["base_dir"] / "backend_tag").read_text().strip() == h["prev_tag"]
    assert (h["base_dir"] / "frontend_tag").read_text().strip() == h["prev_tag"]
    assert (h["base_dir"] / "market_ingest_tag").read_text().strip() == h["prev_tag"]


def test_selective_deploy_backend_only_keeps_frontend_and_unchanged_ingest(tmp_path: Path) -> None:
    h = _setup_vps_harness(tmp_path)
    tag = "cccc33333333"
    tgz = _build_release_tgz(
        tag=tag,
        commit_sha=tag + "0" * 28,
        commit_epoch=1700000200,
        deploy_script_bytes=h["deploy_bytes"],
        compose_bytes=h["compose_bytes"],
        be_built=True,
        fe_built=False,
        market_ingest_hash="ingesthash-v1\n",  # unchanged -> keep market-ingest on prev_tag
    )
    proc = _run_deploy(h, tag, tgz)
    assert proc.returncode == 0, proc.stderr.decode()
    logs = _read_logs(h["log_file"])
    ups = [e for e in logs if e["cmd"] == "compose_up"]
    assert len(ups) == 1
    assert ups[0]["resolved"]["backend"] == f"huseynovlar-terminal-backend:{tag}"
    assert ups[0]["resolved"]["frontend"] == f"huseynovlar-terminal-frontend:{h['prev_tag']}"
    assert ups[0]["resolved"]["market-ingest"] == f"huseynovlar-terminal-backend:{h['prev_tag']}"
    # Frontend & market-ingest MUST NOT be recreated!
    assert "terminal-frontend" not in ups[0]["recreated"]
    assert "terminal-market-ingest" not in ups[0]["recreated"]
    assert set(ups[0]["recreated"]) == {"terminal-backend", "terminal-worker", "terminal-freellmapi"}
    assert (h["base_dir"] / "backend_tag").read_text().strip() == tag
    assert (h["base_dir"] / "frontend_tag").read_text().strip() == h["prev_tag"]
    assert (h["base_dir"] / "market_ingest_tag").read_text().strip() == h["prev_tag"]


def test_selective_deploy_frontend_only_keeps_backend_and_ingest(tmp_path: Path) -> None:
    h = _setup_vps_harness(tmp_path)
    tag = "dddd44444444"
    tgz = _build_release_tgz(
        tag=tag,
        commit_sha=tag + "0" * 28,
        commit_epoch=1700000300,
        deploy_script_bytes=h["deploy_bytes"],
        compose_bytes=h["compose_bytes"],
        be_built=False,
        fe_built=True,
    )
    proc = _run_deploy(h, tag, tgz)
    assert proc.returncode == 0, proc.stderr.decode()
    logs = _read_logs(h["log_file"])
    ups = [e for e in logs if e["cmd"] == "compose_up"]
    assert len(ups) == 1
    assert ups[0]["resolved"]["frontend"] == f"huseynovlar-terminal-frontend:{tag}"
    assert ups[0]["resolved"]["backend"] == f"huseynovlar-terminal-backend:{h['prev_tag']}"
    assert ups[0]["resolved"]["market-ingest"] == f"huseynovlar-terminal-backend:{h['prev_tag']}"
    # Only terminal-frontend recreated; backend/worker/freellmapi/market-ingest untouched!
    assert ups[0]["recreated"] == ["terminal-frontend"]
    assert (h["base_dir"] / "frontend_tag").read_text().strip() == tag
    assert (h["base_dir"] / "backend_tag").read_text().strip() == h["prev_tag"]


def test_selective_deploy_full_build_and_repeated_deploy_with_missing_tag_files(tmp_path: Path) -> None:
    h = _setup_vps_harness(tmp_path)
    tag1 = "eeee55555555"
    tgz1 = _build_release_tgz(
        tag=tag1,
        commit_sha=tag1 + "0" * 28,
        commit_epoch=1700000400,
        deploy_script_bytes=h["deploy_bytes"],
        compose_bytes=h["compose_bytes"],
        be_built=True,
        fe_built=True,
        market_ingest_hash="ingesthash-v2\n",
    )
    p1 = _run_deploy(h, tag1, tgz1)
    assert p1.returncode == 0, p1.stderr.decode()
    assert (h["base_dir"] / "backend_tag").read_text().strip() == tag1
    assert (h["base_dir"] / "frontend_tag").read_text().strip() == tag1
    assert (h["base_dir"] / "market_ingest_tag").read_text().strip() == tag1

    # Delete tag files to simulate legacy host state, then run a repeated selective deploy (feeder-only)
    (h["base_dir"] / "backend_tag").unlink()
    (h["base_dir"] / "frontend_tag").unlink()
    (h["base_dir"] / "market_ingest_tag").unlink()
    tag2 = "ffff66666666"
    tgz2 = _build_release_tgz(
        tag=tag2,
        commit_sha=tag2 + "0" * 28,
        commit_epoch=1700000500,
        deploy_script_bytes=h["deploy_bytes"],
        compose_bytes=h["compose_bytes"],
        be_built=False,
        fe_built=False,
        include_feeder=True,
        market_ingest_hash="ingesthash-v2\n",
    )
    p2 = _run_deploy(h, tag2, tgz2)
    assert p2.returncode == 0, p2.stderr.decode()
    # Recovered active tags from running containers and skipped compose up!
    assert "skipping docker compose up (zero container restarts)" in p2.stdout.decode()
    assert (h["base_dir"] / "backend_tag").read_text().strip() == tag1
    assert (h["base_dir"] / "frontend_tag").read_text().strip() == tag1
    assert (h["base_dir"] / "market_ingest_tag").read_text().strip() == tag1


def test_selective_deploy_rollback_on_healthcheck_failure(tmp_path: Path) -> None:
    h = _setup_vps_harness(tmp_path, fail_healthz=True)
    tag = "777788889999"
    tgz = _build_release_tgz(
        tag=tag,
        commit_sha=tag + "0" * 28,
        commit_epoch=1700000600,
        deploy_script_bytes=h["deploy_bytes"],
        compose_bytes=h["compose_bytes"],
        be_built=True,
        fe_built=False,
    )
    proc = _run_deploy(h, tag, tgz)
    assert proc.returncode == 1
    assert "initiating automatic rollback" in proc.stderr.decode()

    logs = _read_logs(h["log_file"])
    ups = [e for e in logs if e["cmd"] == "compose_up"]
    assert len(ups) == 2  # initial up + rollback up
    # Rollback MUST restore exact previous verified local tags!
    assert ups[1]["resolved"]["backend"] == f"huseynovlar-terminal-backend:{h['prev_tag']}"
    assert ups[1]["resolved"]["frontend"] == f"huseynovlar-terminal-frontend:{h['prev_tag']}"
    assert ups[1]["resolved"]["market-ingest"] == f"huseynovlar-terminal-backend:{h['prev_tag']}"
    # State files NOT overwritten on failed deploy
    assert (h["base_dir"] / "current_tag").read_text().strip() == h["prev_tag"]
    assert (h["base_dir"] / "backend_tag").read_text().strip() == h["prev_tag"]


def test_selective_deploy_aborts_before_compose_up_if_local_image_missing(tmp_path: Path) -> None:
    h = _setup_vps_harness(tmp_path)
    # Remove local frontend image so fe_built=0 cannot resolve any valid local frontend tag
    st = json.loads(h["state_file"].read_text(encoding="utf-8"))
    st["images"].pop(f"huseynovlar-terminal-frontend:{h['prev_tag']}")
    h["state_file"].write_text(json.dumps(st), encoding="utf-8")

    tag = "88889999aaaa"
    tgz = _build_release_tgz(
        tag=tag,
        commit_sha=tag + "0" * 28,
        commit_epoch=1700000700,
        deploy_script_bytes=h["deploy_bytes"],
        compose_bytes=h["compose_bytes"],
        be_built=False,
        fe_built=False,
    )
    proc = _run_deploy(h, tag, tgz)
    assert proc.returncode == 1
    assert "not found locally" in proc.stderr.decode()
    # Zero `docker compose up` calls executed!
    logs = _read_logs(h["log_file"])
    assert [e for e in logs if e["cmd"] == "compose_up"] == []
