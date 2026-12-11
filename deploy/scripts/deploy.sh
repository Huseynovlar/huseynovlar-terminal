#!/usr/bin/env bash
# Installed on VPS as /usr/local/bin/huseynovlar-terminal-deploy and bound to
# deploy-bot SSH key via authorized_keys:
#   restrict,command="/usr/local/bin/huseynovlar-terminal-deploy" ssh-ed25519 ...
# GitHub Actions streams release.tgz on stdin. The Native image is staged without starting its service.
set -euo pipefail

BASE=/opt/huseynovlar-terminal

check_proxy_networks() {
  local compose_file="$1"
  local -a compose_files=(-f "$compose_file")
  if [ -f "$BASE/docker-compose.override.yml" ]; then
    compose_files+=(-f "$BASE/docker-compose.override.yml")
  fi
  python3 - "$BASE" "${compose_files[@]}" << 'PYEOF'
import ipaddress
import json
import subprocess
import sys

project = "huseynovlar-terminal"
base, *compose_files = sys.argv[1:]


def read(command, description):
    try:
        return subprocess.run(command, check=True, capture_output=True, text=True).stdout
    except (OSError, subprocess.CalledProcessError):
        # Rendered Compose and its interpolation errors may contain credentials.
        raise SystemExit(f"ERROR: Proxy network preflight could not read {description}.") from None


def read_json(command, description):
    try:
        return json.loads(read(command, description))
    except ValueError:
        raise SystemExit(f"ERROR: Proxy network preflight got invalid JSON for {description}.") from None


def fail(message):
    raise SystemExit(f"ERROR: Proxy network preflight: {message}")


def check():
    compose = read_json([
        "docker", "compose", "-p", project, "--project-directory", base,
        "--env-file", f"{base}/.env", *compose_files, "config", "--format", "json",
    ], "candidate Compose")
    candidates = {}
    for key in ("panel_edge", "panel_proxy"):
        network = compose["networks"][key]
        if network.get("external") or network.get("driver") != "bridge":
            fail(f"{key} must be a managed bridge")
        [ipam] = network["ipam"]["config"]
        subnet = ipaddress.IPv4Network(ipam["subnet"])
        candidates[key] = (network["name"], subnet, ipam.get("gateway"), bool(network.get("internal")))

    edge_name, edge, _, _ = candidates["panel_edge"]
    proxy_name, proxy, _, _ = candidates["panel_proxy"]
    if edge_name == proxy_name or edge.overlaps(proxy):
        fail(f"candidate bridges conflict ({edge_name} {edge}, {proxy_name} {proxy})")

    ids = read(["docker", "network", "ls", "--quiet", "--no-trunc"], "Docker network IDs").split()
    networks = read_json(["docker", "network", "inspect", *ids], "Docker network inventory") if ids else []
    if {network["Id"] for network in networks} != set(ids):
        fail("Docker network inventory changed during inspection")
    routes = read_json(["ip", "-j", "-4", "route", "show", "table", "all"], "IPv4 host routes")

    for key, (name, subnet, gateway, internal) in candidates.items():
        existing_bridge = None
        for network in networks:
            configs = (network.get("IPAM") or {}).get("Config") or []
            allocations = [
                (ipaddress.ip_network(config["Subnet"]), config.get("Gateway"))
                for config in configs if config.get("Subnet")
            ]
            if network["Name"] == name:
                labels = network.get("Labels") or {}
                if (
                    labels.get("com.docker.compose.project") != project
                    or labels.get("com.docker.compose.network") != key
                    or network["Driver"] != "bridge"
                    or network["Internal"] != internal
                    or len(allocations) != 1
                    or allocations[0][0] != subnet
                    or (gateway is not None and allocations[0][1] != gateway)
                ):
                    fail(f"existing Docker network {name} does not match candidate {subnet}")
                bridge_options = network.get("Options") or {}
                existing_bridge = bridge_options.get("com.docker.network.bridge.name") or f"br-{network['Id'][:12]}"
                continue
            for allocated, _ in allocations:
                if allocated.version == 4 and subnet.overlaps(allocated):
                    fail(f"{name} {subnet} overlaps Docker network {network['Name']} {allocated}")

        for route in routes:
            destination = route.get("dst", "default")
            if destination in ("default", "0.0.0.0/0"):
                continue
            prefix = ipaddress.IPv4Network(destination)
            if not subnet.overlaps(prefix):
                continue
            if (
                existing_bridge
                and route.get("dev") == existing_bridge
                and route.get("protocol") == "kernel"
                and prefix.subnet_of(subnet)
            ):
                continue
            fail(f"{name} {subnet} overlaps host route {prefix} on {route.get('dev', 'unknown interface')}")

        print(f"Verified proxy network {name} {subnet}")


try:
    check()
except (KeyError, TypeError, ValueError):
    fail("invalid network or route configuration")
PYEOF
}

if [ "${1:-}" = "--check-proxy-networks" ] && [ -z "${SSH_ORIGINAL_COMMAND:-}" ]; then
  [ "$#" -eq 2 ] || { echo "Usage: $0 --check-proxy-networks /path/to/docker-compose.yml" >&2; exit 1; }
  check_proxy_networks "$2"
  exit
fi

REQUEST="${SSH_ORIGINAL_COMMAND:-}"
if [ "$REQUEST" = native-account-capabilities-v4 ]; then
  printf '%s\n' 'native-account-stage-v4'
  exit
fi
if [ "$REQUEST" = native-account-capabilities-v3 ]; then
  printf '%s\n' 'native-account-stage-v3'
  exit
fi
if [ "$REQUEST" = native-account-capabilities-v2 ]; then
  printf '%s\n' 'native-account-stage-v2'
  exit
fi
if [ "$REQUEST" = native-account-capabilities-v1 ]; then
  printf '%s\n' 'native-account-stage-v1'
  exit
fi
if [ "$REQUEST" = r4-application-capabilities ]; then
  printf '%s\n' 'r4-application-v1'
  exit
fi
NATIVE_ONLY=false
R4_APPLICATION=false
TAG="$REQUEST"
if [[ "$REQUEST" =~ ^stage-native-account[[:space:]]([0-9a-f]{12}(-[1-9][0-9]{0,19}-[1-9][0-9]{0,9})?)$ ]]; then
  NATIVE_ONLY=true
  TAG="${BASH_REMATCH[1]}"
elif [[ "$REQUEST" =~ ^apply-r4-application[[:space:]]([0-9a-f]{12})$ ]]; then
  R4_APPLICATION=true
  TAG="${BASH_REMATCH[1]}"
else
  [[ "$TAG" =~ ^[0-9a-f]{7,40}$ ]] || { echo "invalid release tag" >&2; exit 1; }
fi

exec 9>"$BASE/.deploy.lock"
flock -n 9 || { echo "another deploy is running" >&2; exit 1; }

WORKDIR="$(mktemp -d)"
NATIVE_STAGING=""
trap 'rm -rf "$WORKDIR"; if [ -n "$NATIVE_STAGING" ]; then rm -rf "$NATIVE_STAGING"; fi' EXIT
ARCHIVE="$WORKDIR/release.tgz"
TMP="$WORKDIR/pkg"
mkdir -p "$TMP"

# Buffer stdin to archive file first so we can inspect members BEFORE extraction
cat > "$ARCHIVE"
[ -s "$ARCHIVE" ] || { echo "ERROR: Empty release archive on stdin." >&2; exit 1; }

if [ "$NATIVE_ONLY" = true ] || [ "$R4_APPLICATION" = true ]; then
  python3 - "$ARCHIVE" "$NATIVE_ONLY" <<'PYEOF'
import sys
import tarfile

expected = {"SHA256SUMS", "release-manifest.json"}
if sys.argv[2] == "true":
    expected.update(("native-account.tar", "native-account.compose.yml", "native-account.existing-terminal.yml"))
else:
    expected.update(("backend.tar", "frontend.tar"))
with tarfile.open(sys.argv[1], "r:gz") as archive:
    for member in archive:
        if member.name == "." and member.isdir():
            continue
        name = member.name.removeprefix("./")
        if name not in expected or not member.isfile():
            raise SystemExit("ERROR: Unexpected or duplicate member in scoped release bundle")
        expected.remove(name)
if expected:
    raise SystemExit("ERROR: Missing member in scoped release bundle")
PYEOF
fi

# ---------------------------------------------------------------------------
# 0a. Pre-extraction archive security scan (block path traversal, symlinks, hardlinks, devices)
# ---------------------------------------------------------------------------
tar -tvzf "$ARCHIVE" | python3 -c '
import re, sys
count = 0
for raw in sys.stdin:
    line = raw.rstrip("\r\n")
    if not line:
        continue
    count += 1
    ftype = line[0]
    if ftype not in ("-", "d"):
        raise SystemExit(f"ERROR: Forbidden archive entry type ({ftype!r}) in release.tgz: {line}")
    parts = line.split(None, 5)
    if len(parts) < 6:
        raise SystemExit(f"ERROR: Malformed tar listing line: {line}")
    name = parts[5]
    if " -> " in name:
        raise SystemExit(f"ERROR: Symlink/hardlink target forbidden in release.tgz: {name}")
    norm = name[2:] if name.startswith("./") else name
    if norm.startswith("/") or re.search(r"(^|/)\.\.(/|$)", norm):
        raise SystemExit(f"ERROR: Path traversal forbidden in release.tgz: {name}")
if count == 0:
    raise SystemExit("ERROR: Empty tar archive.")
'

tar -xzf "$ARCHIVE" -C "$TMP" --no-same-owner --no-same-permissions
rm -f "$ARCHIVE"

# ---------------------------------------------------------------------------
# 0b. Mandatory SHA256SUMS & release-manifest.json verification (NO `source release_meta.env`)
# ---------------------------------------------------------------------------
[ -f "$TMP/SHA256SUMS" ] && [ ! -L "$TMP/SHA256SUMS" ] || {
  echo "ERROR: Missing mandatory SHA256SUMS in release bundle." >&2
  exit 1
}
[ -f "$TMP/release-manifest.json" ] && [ ! -L "$TMP/release-manifest.json" ] || {
  echo "ERROR: Missing mandatory release-manifest.json in release bundle." >&2
  exit 1
}

echo "Verifying mandatory release bundle SHA256SUMS..."
python3 - "$TMP/SHA256SUMS" << 'PYEOF'
import re, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    for ln_no, raw in enumerate(fh, 1):
        line = raw.rstrip("\r\n")
        if not line:
            continue
        m = re.match(r"^([0-9a-f]{64})  ([^/\r\n]+)$", line)
        if not m or m.group(2) in (".", ".."):
            raise SystemExit(f"ERROR: Unsafe or malformed entry in SHA256SUMS line {ln_no}: {line!r}")
PYEOF
(cd "$TMP" && sha256sum -c SHA256SUMS --strict --quiet)

# Validate release-manifest.json against TAG, SHA256SUMS, and component declarations
MANIFEST_OUT="$(python3 - "$TMP/release-manifest.json" "$TMP/SHA256SUMS" "$TMP" "$TAG" "$NATIVE_ONLY" "$R4_APPLICATION" << 'PYEOF'
import hashlib, json, os, re, sys, tarfile

manifest_path, sums_path, pkg_dir, expected_tag, native_only, r4_application = sys.argv[1:]
native_only = native_only == "true"
r4_application = r4_application == "true"
with open(manifest_path, encoding="utf-8") as fh:
    m = json.load(fh)

tag = str(m.get("tag") or "")
commit_sha = str(m.get("commit_sha") or "")
commit_epoch = m.get("commit_epoch")
force_deploy = bool(m.get("force_deploy", False))

if tag != expected_tag:
    raise SystemExit(f"ERROR: Manifest tag ({tag!r}) != SSH tag ({expected_tag!r})")
if not re.fullmatch(r"[0-9a-f]{40}", commit_sha) or not commit_sha.startswith(expected_tag.split("-")[0]):
    raise SystemExit(f"ERROR: Manifest commit_sha ({commit_sha!r}) does not match tag ({expected_tag!r})")
if not isinstance(commit_epoch, int) or commit_epoch <= 0:
    raise SystemExit(f"ERROR: Invalid commit_epoch in manifest: {commit_epoch!r}")

checksummed = {}
with open(sums_path, encoding="utf-8") as fh:
    for line in fh:
        line = line.strip()
        if not line:
            continue
        h, fname = line.split(None, 1)
        if fname in checksummed:
            raise SystemExit("ERROR: Duplicate checksum entry in release manifest")
        checksummed[fname] = h

comps = m.get("components") or {}
native_files = ("native-account.tar", "native-account.compose.yml", "native-account.existing-terminal.yml")
deploy_sha_manifest = ""
if native_only:
    if (
        m.get("delivery") != "native-account-only" or m.get("force_deploy") is not False
        or set(comps) != {"native_account"} or not isinstance(comps["native_account"], dict)
        or set(checksummed) != {"release-manifest.json", *native_files}
    ):
        raise SystemExit("ERROR: Native-only delivery requires an exclusive disabled candidate manifest")
elif r4_application:
    if (
        m.get("delivery") != "r4-application" or m.get("force_deploy") is not False
        or set(comps) != {"backend", "frontend"}
        or any(not isinstance(component, dict) or component.get("built") is not True for component in comps.values())
        or set(checksummed) != {"release-manifest.json", "backend.tar", "frontend.tar"}
    ):
        raise SystemExit("ERROR: R4 application delivery requires exactly two application images")
else:
    if m.get("delivery") == "native-account-only":
        raise SystemExit("ERROR: Use the Native-only receiver command for this bundle")
    if m.get("delivery") == "r4-application":
        raise SystemExit("ERROR: Use the R4 application receiver command for this bundle")
    for req in ("release-manifest.json", "docker-compose.yml", "deploy.sh", "market_ingest.sha256"):
        if req not in checksummed:
            raise SystemExit(f"ERROR: Required file {req!r} missing from SHA256SUMS")
    deploy_sha_manifest = str(m.get("deploy_script_sha256") or "")
    if not re.fullmatch(r"[0-9a-f]{64}", deploy_sha_manifest) or deploy_sha_manifest != checksummed["deploy.sh"]:
        raise SystemExit("ERROR: Manifest missing mandatory 64-hex deploy_script_sha256 matching deploy.sh in SHA256SUMS")

be = comps.get("backend") or {}
fe = comps.get("frontend") or {}
be_built = bool(be.get("built", False))
fe_built = bool(fe.get("built", False))
be_digest = str(be.get("digest") or "")
fe_digest = str(fe.get("digest") or "")

if be_built:
    if "backend.tar" not in checksummed and "backend.tar.gz" not in checksummed:
        raise SystemExit("ERROR: Manifest declares backend built=true, but backend image tar missing from SHA256SUMS")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", be_digest):
        raise SystemExit(f"ERROR: Invalid backend digest in manifest: {be_digest!r}")
elif os.path.exists(os.path.join(pkg_dir, "backend.tar")) or os.path.exists(os.path.join(pkg_dir, "backend.tar.gz")):
    raise SystemExit("ERROR: Unexpected backend image tar present when manifest declares built=false")

if fe_built:
    if "frontend.tar" not in checksummed and "frontend.tar.gz" not in checksummed:
        raise SystemExit("ERROR: Manifest declares frontend built=true, but frontend image tar missing from SHA256SUMS")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", fe_digest):
        raise SystemExit(f"ERROR: Invalid frontend digest in manifest: {fe_digest!r}")
elif os.path.exists(os.path.join(pkg_dir, "frontend.tar")) or os.path.exists(os.path.join(pkg_dir, "frontend.tar.gz")):
    raise SystemExit("ERROR: Unexpected frontend image tar present when manifest declares built=false")

native = comps.get("native_account")
native_digest = ""
native_tag = ""
native_image_ids = set()


def image_metadata(image, name):
    member = image.getmember(name)
    if not member.isfile() or member.size > 1048576:
        raise ValueError("Invalid image metadata entry")
    return image.extractfile(member).read()


def sha256_digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def oci_blob(descriptor):
    digest = descriptor["digest"]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("Invalid OCI descriptor digest")
    return "blobs/sha256/" + digest.split(":", 1)[1]


def oci_document(image, descriptor):
    data = image_metadata(image, oci_blob(descriptor))
    if descriptor["size"] != len(data) or descriptor["digest"] != sha256_digest(data):
        raise ValueError("OCI metadata differs from its descriptor")
    return json.loads(data)


if native is None:
    if any(os.path.exists(os.path.join(pkg_dir, name)) for name in native_files):
        raise SystemExit("ERROR: Unexpected Native Account Gateway candidate files")
else:
    if not isinstance(native, dict) or native.get("enabled") is not False:
        raise SystemExit("ERROR: Native Account Gateway requires an explicitly disabled, release-tagged candidate")
    native_ref = native.get("image")
    prefix = "huseynovlar-native-account:"
    if not isinstance(native_ref, str) or not native_ref.startswith(prefix):
        raise SystemExit("ERROR: Invalid Native Account Gateway image reference")
    native_tag = native_ref[len(prefix):]
    candidate_prefix = commit_sha[:12]
    unique_tag = re.fullmatch(rf"{candidate_prefix}-[1-9][0-9]{{0,19}}-[1-9][0-9]{{0,9}}", native_tag)
    if not (native_tag == tag or not native_only and unique_tag):
        raise SystemExit("ERROR: Native Account Gateway image tag differs from the release")
    native_digest = native.get("digest")
    if not isinstance(native_digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", native_digest):
        raise SystemExit("ERROR: Invalid Native Account Gateway image digest")
    if not all(name in checksummed for name in native_files):
        raise SystemExit("ERROR: Missing checksummed Native Account Gateway release files")
    if native.get("archive_sha256") != checksummed[native_files[0]]:
        raise SystemExit("ERROR: Native Account Gateway archive SHA-256 differs from its manifest")
    try:
        with tarfile.open(os.path.join(pkg_dir, native_files[0]), "r:") as image:
            saved = json.loads(image_metadata(image, "manifest.json"))
            if len(saved) != 1 or saved[0]["RepoTags"] != [native_ref]:
                raise ValueError("Unexpected saved image reference")
            config_bytes = image_metadata(image, saved[0]["Config"])
            config_digest = sha256_digest(config_bytes)
            platform = json.loads(config_bytes)
            if platform.get("os") != "linux" or platform.get("architecture") != "amd64":
                raise ValueError("Saved image requires Linux AMD64")
            native_image_ids.add(config_digest)
            if "index.json" in image.getnames():
                root, = json.loads(image_metadata(image, "index.json"))["manifests"]
                annotations = root["annotations"]
                if annotations.get("org.opencontainers.image.ref.name") != native_tag or annotations.get(
                    "io.containerd.image.name", native_ref
                ) not in (native_ref, f"docker.io/library/{native_ref}"):
                    raise ValueError("OCI image reference differs from the release tag")
                manifest_desc = root
                document = oci_document(image, root)
                if "manifests" in document:
                    # Docker includes provenance as a separate unknown/unknown attestation.
                    manifest_desc, = (
                        desc for desc in document["manifests"]
                        if not (
                            desc.get("platform") == {"os": "unknown", "architecture": "unknown"}
                            and desc.get("annotations", {}).get("vnd.docker.reference.type") == "attestation-manifest"
                        )
                    )
                    if manifest_desc.get("platform") != {"os": "linux", "architecture": "amd64"}:
                        raise ValueError("OCI index requires one Linux AMD64 image")
                    document = oci_document(image, manifest_desc)
                if (
                    document["config"]["digest"] != config_digest
                    or document["config"]["size"] != len(config_bytes)
                    or oci_blob(document["config"]) != saved[0]["Config"]
                    or [oci_blob(layer) for layer in document["layers"]] != saved[0]["Layers"]
                ):
                    raise ValueError("OCI image differs from the saved Linux AMD64 image")
                native_image_ids.update((root["digest"], manifest_desc["digest"]))
            if native_digest not in native_image_ids:
                raise ValueError("Saved image digest mismatch")
    except (AttributeError, IndexError, KeyError, OSError, TypeError, ValueError, tarfile.TarError):
        raise SystemExit("ERROR: Native Account Gateway image archive failed validation") from None

# Emit strictly validated newline-delimited scalar values (never shell-sourced!)
print(commit_sha)
print(commit_epoch)
print("1" if force_deploy else "0")
print("1" if be_built else "0")
print(be_digest)
print("1" if fe_built else "0")
print(fe_digest)
print(native_digest)
print(" ".join(sorted(native_image_ids)))
print(native_tag)
print(deploy_sha_manifest or "-")
PYEOF
)"

{
  read -r COMMIT_SHA
  read -r COMMIT_EPOCH
  read -r FORCE_DEPLOY
  read -r MANIFEST_BE_BUILT
  read -r MANIFEST_BE_DIGEST
  read -r MANIFEST_FE_BUILT
  read -r MANIFEST_FE_DIGEST
  read -r MANIFEST_NATIVE_DIGEST
  read -r MANIFEST_NATIVE_IMAGE_IDS
  read -r NATIVE_CANDIDATE_TAG
  read -r MANIFEST_DEPLOY_SHA
} <<< "$MANIFEST_OUT"

echo "Verified release manifest: tag=$TAG commit=$COMMIT_SHA epoch=$COMMIT_EPOCH be_built=$MANIFEST_BE_BUILT fe_built=$MANIFEST_FE_BUILT"

stage_native_account() {
  NATIVE_RELEASES="$BASE/native-account-releases"
  NATIVE_RELEASE="$NATIVE_RELEASES/$NATIVE_CANDIDATE_TAG"
  NATIVE_IMAGE="huseynovlar-native-account:$NATIVE_CANDIDATE_TAG"
  if ! LOADED_NATIVE_ID="$(docker image inspect "$NATIVE_IMAGE" --format='{{.Id}}' 2>/dev/null)"; then
    docker load -i "$TMP/native-account.tar"
    LOADED_NATIVE_ID="$(docker image inspect "$NATIVE_IMAGE" --format='{{.Id}}')"
  fi
  if ! [[ "$LOADED_NATIVE_ID" =~ ^sha256:[0-9a-f]{64}$ ]] ||
    [[ " $MANIFEST_NATIVE_IMAGE_IDS " != *" $LOADED_NATIVE_ID "* ]]; then
    echo "ERROR: Native Account Gateway tag does not resolve to a verified image ID." >&2
    exit 1
  fi
  if [ -d "$NATIVE_RELEASE" ]; then
    (cd "$NATIVE_RELEASE" && sha256sum -c SHA256SUMS --strict --quiet)
    if [ -e "$NATIVE_RELEASE/installed-image-id" ]; then
      test "$(cat "$NATIVE_RELEASE/installed-image-id")" = "$LOADED_NATIVE_ID"
    fi
    cmp -s "$TMP/native-account.compose.yml" "$NATIVE_RELEASE/compose.yml"
    cmp -s "$TMP/native-account.existing-terminal.yml" "$NATIVE_RELEASE/compose.existing-terminal.yml"
    python3 - "$NATIVE_RELEASE/release-manifest.json" "$TMP/release-manifest.json" <<'PYEOF'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as staged, open(sys.argv[2], encoding="utf-8") as incoming:
    if json.load(staged)["components"]["native_account"] != json.load(incoming)["components"]["native_account"]:
        raise SystemExit("ERROR: Existing Native Account Gateway candidate differs from release")
PYEOF
  else
    mkdir -p "$NATIVE_RELEASES"
    NATIVE_STAGING="$(mktemp -d "$NATIVE_RELEASES/.staging.XXXXXXXX")"
    chmod 0750 "$NATIVE_STAGING"
    cp "$TMP/native-account.compose.yml" "$NATIVE_STAGING/compose.yml"
    cp "$TMP/native-account.existing-terminal.yml" "$NATIVE_STAGING/compose.existing-terminal.yml"
    cp "$TMP/release-manifest.json" "$NATIVE_STAGING/release-manifest.json"
    printf '%s\n' "$LOADED_NATIVE_ID" > "$NATIVE_STAGING/installed-image-id"
    (cd "$NATIVE_STAGING" && sha256sum compose.yml compose.existing-terminal.yml release-manifest.json installed-image-id > SHA256SUMS)
    python3 -c 'import os, sys; os.rename(*sys.argv[1:])' "$NATIVE_STAGING" "$NATIVE_RELEASE"
    NATIVE_STAGING=""
  fi
  echo "Verified Native Account Gateway installed image ID: $LOADED_NATIVE_ID"
  echo "Staged disabled Native Account Gateway candidate: $NATIVE_RELEASE"
}

if [ "$NATIVE_ONLY" = true ]; then
  stage_native_account
  printf 'Native-only receipt: image=huseynovlar-native-account:%s digest=%s enabled=false terminal_services=untouched path=%s\n' \
    "$TAG" "$MANIFEST_NATIVE_DIGEST" "$NATIVE_RELEASE"
  exit
fi

if [ -n "$COMMIT_EPOCH" ] && [ "$FORCE_DEPLOY" != "1" ] && [ -f "$BASE/current_commit_epoch" ]; then
  CUR_EPOCH="$(cat "$BASE/current_commit_epoch" 2>/dev/null || echo 0)"
  if [[ "$COMMIT_EPOCH" =~ ^[0-9]+$ ]] && [[ "$CUR_EPOCH" =~ ^[0-9]+$ ]]; then
    if (( COMMIT_EPOCH < CUR_EPOCH )); then
      echo "ERROR: Refusing stale release $TAG (commit_epoch=$COMMIT_EPOCH < deployed=$CUR_EPOCH)." >&2
      exit 1
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Helpers: systemctl / root-safe wrappers & private NetBird IP validation
# ---------------------------------------------------------------------------
run_privileged() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    sudo -n "$@"
  else
    return 126
  fi
}

read_env_var() {
  local key="$1" file="$2" val=""
  [ -f "$file" ] || return 0
  val="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file" | tail -n 1 | sed -E "s/^[[:space:]]*(export[[:space:]]+)?${key}=//" | tr -d '\r')"
  val="${val#\"}" ; val="${val%\"}"
  val="${val#\'}" ; val="${val%\'}"
  printf '%s' "$val"
}

validate_private_bind_ip() {
  local ip="$1"
  if [ -z "$ip" ]; then
    echo "ERROR: BACKEND_PRIVATE_BIND_IP is not set in $BASE/.env (refusing 0.0.0.0 fallback)" >&2
    return 1
  fi
  case "$ip" in
    0.0.0.0|::|"[::]"|"*"|0:0:0:0:0:0:0:0)
      echo "ERROR: BACKEND_PRIVATE_BIND_IP='$ip' is a wildcard/public bind; forbidden." >&2
      return 1
      ;;
  esac
  if ! [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    echo "ERROR: BACKEND_PRIVATE_BIND_IP='$ip' is not a valid IPv4 address." >&2
    return 1
  fi
  local o1 o2 o3 o4
  IFS='.' read -r o1 o2 o3 o4 <<< "$ip"
  for oct in "$o1" "$o2" "$o3" "$o4"; do
    if (( oct < 0 || oct > 255 )); then
      echo "ERROR: BACKEND_PRIVATE_BIND_IP='$ip' has out-of-range octet." >&2
      return 1
    fi
  done
  local is_private=0
  if (( o1 == 100 && o2 >= 64 && o2 <= 127 )); then is_private=1; fi
  if (( o1 == 10 )); then is_private=1; fi
  if (( o1 == 172 && o2 >= 16 && o2 <= 31 )); then is_private=1; fi
  if (( o1 == 192 && o2 == 168 )); then is_private=1; fi
  if (( o1 == 127 )); then is_private=1; fi
  if (( is_private == 0 )); then
    echo "ERROR: BACKEND_PRIVATE_BIND_IP='$ip' is not a private/NetBird IPv4 address." >&2
    return 1
  fi
  if command -v ip >/dev/null 2>&1; then
    if ! ip -o -4 addr show | awk '{print $4}' | cut -d/ -f1 | grep -Fxq "$ip"; then
      echo "ERROR: BACKEND_PRIVATE_BIND_IP='$ip' is not assigned to any local interface (is NetBird up?)." >&2
      return 1
    fi
  fi
}

read_tag_file() {
  local file="$1" val=""
  [ -f "$file" ] || return 0
  val="$(tr -d '[:space:]' < "$file" 2>/dev/null || true)"
  printf '%s' "$val"
}

resolve_existing_image_tag() {
  local repo="$1" container="$2" primary="$3" fallback="$4"
  if [ -n "$primary" ] && docker image inspect "${repo}:${primary}" >/dev/null 2>&1; then
    printf '%s' "$primary"
    return 0
  fi
  if [ -n "$container" ]; then
    local cimg ctag
    cimg="$(docker inspect --format='{{.Config.Image}}' "$container" 2>/dev/null || true)"
    case "$cimg" in
      "${repo}:"*)
        ctag="${cimg#${repo}:}"
        if [ -n "$ctag" ] && docker image inspect "${repo}:${ctag}" >/dev/null 2>&1; then
          printf '%s' "$ctag"
          return 0
        fi
        ;;
    esac
  fi
  if [ -n "$fallback" ] && docker image inspect "${repo}:${fallback}" >/dev/null 2>&1; then
    printf '%s' "$fallback"
    return 0
  fi
  return 0
}

with_compose_image_tags() {
  local base_tag="$1" be_tag="$2" fe_tag="$3" ing_tag="$4"; shift 4
  IMAGE_TAG="${be_tag:-$base_tag}" \
  BACKEND_IMAGE_TAG="$be_tag" \
  FRONTEND_IMAGE_TAG="$fe_tag" \
  MARKET_INGEST_IMAGE_TAG="$ing_tag" \
    "$@"
}

PREV="$(read_tag_file "$BASE/current_tag")"
RAW_PREV_BACKEND_TAG="$(read_tag_file "$BASE/backend_tag")"
RAW_PREV_FRONTEND_TAG="$(read_tag_file "$BASE/frontend_tag")"
MARKET_INGEST_TAG_FILE="$BASE/market_ingest_tag"
MARKET_INGEST_HASH_FILE="$BASE/market_ingest.sha256"
RAW_PREV_INGEST_TAG="$(read_tag_file "$MARKET_INGEST_TAG_FILE")"

PREV_BACKEND_TAG="$(resolve_existing_image_tag "huseynovlar-terminal-backend" "terminal-backend" "$RAW_PREV_BACKEND_TAG" "$PREV")"
PREV_FRONTEND_TAG="$(resolve_existing_image_tag "huseynovlar-terminal-frontend" "terminal-frontend" "$RAW_PREV_FRONTEND_TAG" "$PREV")"
PREV_INGEST_TAG="$(resolve_existing_image_tag "huseynovlar-terminal-backend" "terminal-market-ingest" "$RAW_PREV_INGEST_TAG" "$PREV_BACKEND_TAG")"

# ---------------------------------------------------------------------------
# 1. Resolve selective component tags and check candidate networks before loading images
# ---------------------------------------------------------------------------
BACKEND_TAG="$PREV_BACKEND_TAG"
FRONTEND_TAG="$PREV_FRONTEND_TAG"
if [ "$MANIFEST_BE_BUILT" = "1" ]; then
  BACKEND_TAG="$TAG"
fi
if [ "$MANIFEST_FE_BUILT" = "1" ]; then
  FRONTEND_TAG="$TAG"
fi

INGEST_TAG="$BACKEND_TAG"
if [ "$R4_APPLICATION" = true ]; then
  INGEST_TAG="$PREV_INGEST_TAG"
  if [ -z "$PREV_BACKEND_TAG" ] || [ -z "$PREV_FRONTEND_TAG" ] || [ -z "$INGEST_TAG" ]; then
    echo "ERROR: R4 needs the running application and Market Ingest rollback tags." >&2
    exit 1
  fi
  for container in terminal-backend terminal-frontend terminal-market-ingest; do
    actual_image="$(docker inspect --format='{{.Config.Image}}' "$container")"
    case "$container" in
      terminal-backend) expected_image="huseynovlar-terminal-backend:$PREV_BACKEND_TAG" ;;
      terminal-frontend) expected_image="huseynovlar-terminal-frontend:$PREV_FRONTEND_TAG" ;;
      terminal-market-ingest) expected_image="huseynovlar-terminal-backend:$INGEST_TAG" ;;
    esac
    if [ "$actual_image" != "$expected_image" ]; then
      echo "ERROR: Running $container image differs from its recorded rollback tag." >&2
      exit 1
    fi
  done
  # Preserve Market Ingest's explicit tag even on hosts using the old fallback.
  if [ "$RAW_PREV_INGEST_TAG" != "$INGEST_TAG" ]; then
    echo "ERROR: Pin the current Market Ingest image in market_ingest_tag before applying R4." >&2
    exit 1
  fi
  schema="$(docker exec terminal-postgres sh -ec '
    export PGCONNECT_TIMEOUT=5 PGOPTIONS="-c statement_timeout=5000" PGPASSWORD="$POSTGRES_PASSWORD"
    exec psql -XAtw --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --command "SELECT version_num FROM alembic_version"
  ')"
  case "$schema" in
    0019_monitor_native_wss|0021_native_ledger_enrollment) ;;
    *) echo "ERROR: Database revision is outside the supported R4 application revisions." >&2; exit 1 ;;
  esac
fi
if [ -f "$TMP/market_ingest.sha256" ] && [ -f "$MARKET_INGEST_HASH_FILE" ] && [ -n "$PREV_INGEST_TAG" ]; then
  if cmp -s "$TMP/market_ingest.sha256" "$MARKET_INGEST_HASH_FILE"; then
    if docker image inspect "huseynovlar-terminal-backend:$PREV_INGEST_TAG" >/dev/null 2>&1; then
      INGEST_TAG="$PREV_INGEST_TAG"
      echo "INFO: market-ingest code unchanged; keeping terminal-market-ingest on $INGEST_TAG (zero feeder disconnect)."
    fi
  fi
fi

if [ "$R4_APPLICATION" = true ]; then
  with_compose_image_tags "$TAG" "$BACKEND_TAG" "$FRONTEND_TAG" "$INGEST_TAG" \
    check_proxy_networks "$BASE/docker-compose.yml"
  for image_spec in "huseynovlar-terminal-backend:$BACKEND_TAG=$MANIFEST_BE_DIGEST" \
                    "huseynovlar-terminal-frontend:$FRONTEND_TAG=$MANIFEST_FE_DIGEST"; do
    existing_id="$(docker image inspect "${image_spec%=*}" --format='{{.Id}}' 2>/dev/null || true)"
    if [ -n "$existing_id" ] && [ "$existing_id" != "${image_spec#*=}" ]; then
      echo "ERROR: A local R4 image tag already names a different image. Preserve rollback images." >&2
      exit 1
    fi
  done
else
  with_compose_image_tags "$TAG" "$BACKEND_TAG" "$FRONTEND_TAG" "$INGEST_TAG" \
    check_proxy_networks "$TMP/docker-compose.yml"
fi

if [ -n "$MANIFEST_NATIVE_DIGEST" ]; then
  OWNERSHIP_COLUMNS="$(docker exec terminal-postgres sh -ec '
    export PGCONNECT_TIMEOUT=5 PGOPTIONS="-c statement_timeout=5000" PGPASSWORD="$POSTGRES_PASSWORD"
    exec psql -XAtw --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --command "$1"
  ' native-schema "
    SELECT count(*) FROM pg_attribute
    WHERE attrelid = to_regclass('mt5_monitor_connections') AND NOT attisdropped
      AND attname IN ('gateway_owner','native_account_mode','native_session_binding','native_credential_claim')
  ")"
  if [ "$OWNERSHIP_COLUMNS" != "4" ]; then
    echo "ERROR: Apply migration 0016_monitor_gateway_ownership before rolling out Terminal with Native support." >&2
    exit 1
  fi
  stage_native_account
fi

if [ "$MANIFEST_BE_BUILT" = "1" ]; then
  if [ -f "$TMP/backend.tar.gz" ]; then
    echo "Loading backend image ($TAG, gzip)..."
    gzip -dc "$TMP/backend.tar.gz" | docker load
  elif [ -f "$TMP/backend.tar" ]; then
    echo "Loading backend image ($TAG)..."
    docker load -i "$TMP/backend.tar"
  else
    echo "ERROR: Manifest requires backend image tar, but file is missing." >&2
    exit 1
  fi
  LOADED_BE_ID="$(docker image inspect "huseynovlar-terminal-backend:$BACKEND_TAG" --format='{{.Id}}')"
  if [ "$LOADED_BE_ID" != "$MANIFEST_BE_DIGEST" ]; then
    echo "ERROR: Loaded backend image digest ($LOADED_BE_ID) != manifest digest ($MANIFEST_BE_DIGEST)." >&2
    exit 1
  fi
else
  echo "INFO: Backend image omitted from selective bundle; reusing existing tag '$BACKEND_TAG'."
fi

if [ "$MANIFEST_FE_BUILT" = "1" ]; then
  if [ -f "$TMP/frontend.tar.gz" ]; then
    echo "Loading frontend image ($TAG, gzip)..."
    gzip -dc "$TMP/frontend.tar.gz" | docker load
  elif [ -f "$TMP/frontend.tar" ]; then
    echo "Loading frontend image ($TAG)..."
    docker load -i "$TMP/frontend.tar"
  else
    echo "ERROR: Manifest requires frontend image tar, but file is missing." >&2
    exit 1
  fi
  LOADED_FE_ID="$(docker image inspect "huseynovlar-terminal-frontend:$FRONTEND_TAG" --format='{{.Id}}')"
  if [ "$LOADED_FE_ID" != "$MANIFEST_FE_DIGEST" ]; then
    echo "ERROR: Loaded frontend image digest ($LOADED_FE_ID) != manifest digest ($MANIFEST_FE_DIGEST)." >&2
    exit 1
  fi
else
  echo "INFO: Frontend image omitted from selective bundle; reusing existing tag '$FRONTEND_TAG'."
fi

[ -n "$BACKEND_TAG" ] && docker image inspect "huseynovlar-terminal-backend:$BACKEND_TAG" >/dev/null || {
  echo "ERROR: Backend image huseynovlar-terminal-backend:$BACKEND_TAG not found locally." >&2
  exit 1
}
[ -n "$FRONTEND_TAG" ] && docker image inspect "huseynovlar-terminal-frontend:$FRONTEND_TAG" >/dev/null || {
  echo "ERROR: Frontend image huseynovlar-terminal-frontend:$FRONTEND_TAG not found locally." >&2
  exit 1
}

[ -n "$INGEST_TAG" ] && docker image inspect "huseynovlar-terminal-backend:$INGEST_TAG" >/dev/null || {
  echo "ERROR: Market-ingest image huseynovlar-terminal-backend:$INGEST_TAG not found locally." >&2
  exit 1
}

dc_tags() {
  local base_tag="$1" be_tag="$2" fe_tag="$3" ing_tag="$4"; shift 4
  local -a compose_files=(-f "$BASE/docker-compose.yml")
  if [ -f "$BASE/docker-compose.override.yml" ]; then
    compose_files+=(-f "$BASE/docker-compose.override.yml")
  fi
  with_compose_image_tags "$base_tag" "$be_tag" "$fe_tag" "$ing_tag" \
    docker compose -p huseynovlar-terminal --env-file "$BASE/.env" \
    "${compose_files[@]}" "$@"
}

atomic_write() {
  local dest="$1" content="$2" tmpf
  tmpf="$(mktemp "${dest}.tmp.XXXXXX")"
  printf '%s\n' "$content" > "$tmpf"
  mv -f "$tmpf" "$dest"
}

if [ "$R4_APPLICATION" = true ]; then
  head_cid="$TMP/r4-backend-alembic.cid"
  if ! image_head="$(timeout 20s docker run --rm --cidfile "$head_cid" --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --entrypoint python "$LOADED_BE_ID" -m alembic heads 2>/dev/null)" ||
    [ "$image_head" != "$schema (head)" ]; then
    if [ -s "$head_cid" ] && [[ "$(cat "$head_cid")" =~ ^[0-9a-f]{64}$ ]]; then
      timeout 5s docker rm -f "$(cat "$head_cid")" >/dev/null 2>&1 || true
    fi
    echo "ERROR: Verified Backend image must have one Alembic head matching the database revision." >&2
    exit 1
  fi
  if ! dc_tags "$TAG" "$BACKEND_TAG" "$FRONTEND_TAG" "$INGEST_TAG" config --format json 2>/dev/null |
    python3 -c '
import json, sys

services = json.load(sys.stdin)["services"]
tag = sys.argv[1]
for name in ("backend", "frontend"):
    service = services[name]
    if service["image"] != f"huseynovlar-terminal-{name}:{tag}" or service["pull_policy"] != "never":
        raise SystemExit("ERROR: Installed Compose does not resolve the scoped application images.")
environment = services["backend"].get("environment") or {}
for flag in ("MT5_MONITOR_NATIVE_REAL_ENABLED", "MT5_MONITOR_NATIVE_FINANCIAL_ENABLED",
             "MT5_MONITOR_TRUSTED_DEMO_ENABLED", "MT5_MONITOR_TRUSTED_REAL_ENABLED"):
    if str(environment.get(flag, "")).lower() not in ("", "false", "0", "off", "no"):
        raise SystemExit(f"ERROR: {flag} must be disabled for R4 application rollout.")
' "$TAG"; then
    echo "ERROR: Installed Compose failed R4 application preflight." >&2
    exit 1
  fi
  apply_r4_service() {
    local be="$1" fe="$2" service="$3"
    dc_tags "$be" "$be" "$fe" "$INGEST_TAG" \
      up -d --no-deps --no-build --wait --wait-timeout 150 "$service" || return 1
    local status
    status="$(docker inspect --format='{{if .State.Health}}{{.State.Health.Status}}{{end}}' "terminal-$service")" || return 1
    [ "$status" = healthy ]
  }
  # Backend must be healthy before Frontend starts. No service outside this pair is selected.
  if apply_r4_service "$BACKEND_TAG" "$FRONTEND_TAG" backend &&
     apply_r4_service "$BACKEND_TAG" "$FRONTEND_TAG" frontend; then
    atomic_write "$BASE/previous_tag" "$PREV"
    atomic_write "$BASE/backend_tag" "$BACKEND_TAG"
    atomic_write "$BASE/frontend_tag" "$FRONTEND_TAG"
    atomic_write "$BASE/current_tag" "$TAG"
    atomic_write "$BASE/current_commit_epoch" "$COMMIT_EPOCH"
    printf 'R4 application receipt: tag=%s scope=backend,frontend native=untouched\n' "$TAG"
    exit
  fi
  echo "ERROR: R4 application health check failed; restoring both previous images." >&2
  if ! apply_r4_service "$PREV_BACKEND_TAG" "$PREV_FRONTEND_TAG" backend; then
    echo "ERROR: Previous Backend did not recover; operator intervention required." >&2
  fi
  if ! apply_r4_service "$PREV_BACKEND_TAG" "$PREV_FRONTEND_TAG" frontend; then
    echo "ERROR: Previous Frontend did not recover; operator intervention required." >&2
  fi
  exit 1
fi

validate_resolved_compose_images() {
  local rendered_file="$TMP/rendered-compose.json"
  if ! dc_tags "$TAG" "$BACKEND_TAG" "$FRONTEND_TAG" "$INGEST_TAG" config --format json > "$rendered_file"; then
    echo "ERROR: docker compose config --format json failed." >&2
    return 1
  fi
  local resolved_list
  if ! resolved_list="$(python3 - "$rendered_file" "$BACKEND_TAG" "$FRONTEND_TAG" "$INGEST_TAG" "$TAG" "$MANIFEST_BE_BUILT" "$MANIFEST_FE_BUILT" "$PREV_BACKEND_TAG" "$PREV_FRONTEND_TAG" << 'PYEOF'
import json, sys

rendered_path, be_tag, fe_tag, ing_tag, rel_tag, be_built, fe_built, prev_be, prev_fe = sys.argv[1:10]
with open(rendered_path, encoding="utf-8") as fh:
    cfg = json.load(fh)
services = cfg.get("services") or {}
expected = {
    "frontend": f"huseynovlar-terminal-frontend:{fe_tag}",
    "backend": f"huseynovlar-terminal-backend:{be_tag}",
    "worker": f"huseynovlar-terminal-backend:{be_tag}",
    "freellmapi": f"huseynovlar-terminal-backend:{be_tag}",
    "market-ingest": f"huseynovlar-terminal-backend:{ing_tag}",
}
for svc, exp_img in expected.items():
    svc_cfg = services.get(svc)
    if not isinstance(svc_cfg, dict):
        raise SystemExit(f"ERROR: Missing required service {svc!r} in rendered compose config")
    actual_img = str(svc_cfg.get("image") or "")
    if actual_img != exp_img:
        raise SystemExit(f"ERROR: Compose service {svc!r} resolved to {actual_img!r}, expected {exp_img!r}")
    if svc in ("backend", "worker", "freellmapi") and be_built == "0" and rel_tag != prev_be and actual_img.endswith(f":{rel_tag}"):
        raise SystemExit(f"ERROR: Unbuilt release tag {rel_tag!r} leaked into {svc!r} image ({actual_img!r})")
    if svc == "frontend" and fe_built == "0" and rel_tag != prev_fe and actual_img.endswith(f":{rel_tag}"):
        raise SystemExit(f"ERROR: Unbuilt release tag {rel_tag!r} leaked into frontend image ({actual_img!r})")
    print(f"{svc}={actual_img}")
PYEOF
  )"; then
    return 1
  fi
  local line svc img
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    svc="${line%%=*}"
    img="${line#*=}"
    if ! docker image inspect "$img" >/dev/null 2>&1; then
      echo "ERROR: Resolved local image for service '$svc' ($img) does not exist in Docker daemon." >&2
      return 1
    fi
  done <<< "$resolved_list"
  echo "Verified resolved compose images: backend=$BACKEND_TAG frontend=$FRONTEND_TAG market-ingest=$INGEST_TAG"
  return 0
}

# ---------------------------------------------------------------------------
# 2. Validate NetBird private bind IP & new Docker Compose BEFORE touching live state
# ---------------------------------------------------------------------------
BIND_IP="$(read_env_var BACKEND_PRIVATE_BIND_IP "$BASE/.env")"
FRONTEND_LOCAL_PORT="$(read_env_var FRONTEND_LOCAL_PORT "$BASE/.env")"
FRONTEND_LOCAL_PORT="${FRONTEND_LOCAL_PORT:-18443}"
validate_private_bind_ip "$BIND_IP"

COMPOSE_CHANGED=1
if [ -f "$BASE/docker-compose.yml" ]; then
  cp "$BASE/docker-compose.yml" "$TMP/prev-docker-compose.yml"
  if [ -f "$TMP/docker-compose.yml" ] && cmp -s "$TMP/prev-docker-compose.yml" "$TMP/docker-compose.yml"; then
    COMPOSE_CHANGED=0
  fi
fi
if [ -f "$TMP/docker-compose.yml" ]; then
  cp "$TMP/docker-compose.yml" "$BASE/docker-compose.yml"
fi

if ! validate_resolved_compose_images; then
  echo "ERROR: New docker-compose.yml or resolved image tags failed pre-flight validation; restoring previous compose." >&2
  [ -f "$TMP/prev-docker-compose.yml" ] && cp "$TMP/prev-docker-compose.yml" "$BASE/docker-compose.yml"
  exit 1
fi

if [ -d "$TMP/config" ]; then
  rm -rf "$BASE/config"
  cp -r "$TMP/config" "$BASE/config"
fi
if [ -d "$TMP/mql5" ]; then
  rm -rf "$BASE/mql5"
  cp -r "$TMP/mql5" "$BASE/mql5"
fi

docker network inspect exness_mt5_ingest >/dev/null 2>&1 || docker network create exness_mt5_ingest --internal

# ---------------------------------------------------------------------------
# 3. Detect & stop temporary terminal-ingest-proxy right before publishing :8000
# ---------------------------------------------------------------------------
PROXY_SOCKET="terminal-ingest-proxy.socket"
PROXY_SERVICE="terminal-ingest-proxy.service"
PROXY_WAS_ACTIVE=0
PROXY_FILES_PRESENT=0

if [ -f "/etc/systemd/system/$PROXY_SOCKET" ] || [ -f "/etc/systemd/system/$PROXY_SERVICE" ] || [ -f "/usr/local/bin/terminal-ingest-proxy" ]; then
  PROXY_FILES_PRESENT=1
fi
if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet "$PROXY_SOCKET" 2>/dev/null || systemctl is-active --quiet "$PROXY_SERVICE" 2>/dev/null; then
    PROXY_WAS_ACTIVE=1
    echo "Stopping temporary $PROXY_SOCKET and $PROXY_SERVICE before binding ${BIND_IP}:8000..."
    if ! run_privileged systemctl stop "$PROXY_SOCKET" "$PROXY_SERVICE"; then
      echo "ERROR: Cannot stop active $PROXY_SOCKET/$PROXY_SERVICE (insufficient privileges). Aborting before port conflict." >&2
      [ -f "$TMP/prev-docker-compose.yml" ] && cp "$TMP/prev-docker-compose.yml" "$BASE/docker-compose.yml"
      exit 1
    fi
  fi
fi

# ---------------------------------------------------------------------------
# 4. Post-deploy verification: Backend, Frontend, Redis, Postgres, Market Ingest, WSS/Feeder
# ---------------------------------------------------------------------------
is_weekend_closed_utc() {
  local dow hour
  dow="$(date -u +%u)"   # 1=Mon .. 5=Fri, 6=Sat, 7=Sun
  hour="$(date -u +%H)"
  hour=$((10#$hour))
  if (( dow == 6 )); then return 0; fi
  if (( dow == 5 && hour >= 22 )); then return 0; fi
  if (( dow == 7 && hour < 22 )); then return 0; fi
  return 1
}

verify_private_ingest() {
  local attempt
  # 4a. Backend :8000/healthz
  for attempt in $(seq 1 15); do
    if curl -fsS --max-time 3 "http://${BIND_IP}:8000/healthz" >/dev/null 2>&1; then
      break
    fi
    if [ "$attempt" -eq 15 ]; then
      echo "ERROR: http://${BIND_IP}:8000/healthz failed after 15 attempts." >&2
      return 1
    fi
    sleep 1
  done

  # 4b. Market Ingest :8001/healthz & /readyz
  for attempt in $(seq 1 15); do
    if curl -fsS --max-time 3 "http://${BIND_IP}:8001/healthz" >/dev/null 2>&1 && \
       curl -fsS --max-time 3 "http://${BIND_IP}:8001/readyz" >/dev/null 2>&1; then
      break
    fi
    if [ "$attempt" -eq 15 ]; then
      echo "ERROR: http://${BIND_IP}:8001/healthz or /readyz failed after 15 attempts." >&2
      return 1
    fi
    sleep 1
  done

  # 4c. Frontend local healthz
  for attempt in $(seq 1 15); do
    if curl -fsS --max-time 3 "http://127.0.0.1:${FRONTEND_LOCAL_PORT}/healthz" >/dev/null 2>&1; then
      break
    fi
    if [ "$attempt" -eq 15 ]; then
      echo "ERROR: http://127.0.0.1:${FRONTEND_LOCAL_PORT}/healthz failed after 15 attempts." >&2
      return 1
    fi
    sleep 1
  done

  # 4d. Redis & PostgreSQL container health
  for cname in terminal-redis terminal-postgres; do
    local hst
    hst="$(docker inspect --format='{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cname" 2>/dev/null || echo missing)"
    if [ "$hst" != "healthy" ] && [ "$hst" != "running" ]; then
      echo "ERROR: $cname is not healthy (status=$hst)." >&2
      return 1
    fi
  done

  # 4e. Verify zero 0.0.0.0/wildcard exposure on ports 8000 & 8001
  if command -v ss >/dev/null 2>&1; then
    local listeners port
    for port in 8000 8001; do
      listeners="$(ss -H -ltn "( sport = :${port} )" 2>/dev/null || true)"
      if printf '%s\n' "$listeners" | grep -Eq "(^|[[:space:]])(0\\.0\\.0\\.0:${port}|\\*:${port}|\\[::\\]:${port}|:::${port})([[:space:]]|$)"; then
        echo "ERROR: TCP ${port} is bound to a wildcard/public address: $listeners" >&2
        return 1
      fi
      if ! printf '%s\n' "$listeners" | grep -Fq "${BIND_IP}:${port}"; then
        echo "ERROR: TCP ${port} is not listening on ${BIND_IP}:${port} (found: $listeners)" >&2
        return 1
      fi
    done
  fi

  # 4f. Native Feeder & Market Ingest status check (trading-session aware)
  local feed_json
  feed_json="$(curl -fsS --max-time 3 "http://${BIND_IP}:8001/api/v1/mt5-feed/status" 2>/dev/null || true)"
  if [ -n "$feed_json" ]; then
    if is_weekend_closed_utc; then
      echo "INFO: Weekend market close (UTC); Market Ingest status reachable (stale ticks expected)."
    elif printf '%s' "$feed_json" | grep -q '"connected":true'; then
      echo "INFO: Market Ingest :8001 feeder connected & streaming."
    else
      echo "WARN: Market Ingest :8001 reachable, feeder currently reconnecting."
    fi
  fi
  return 0
}

rollback_deploy() {
  echo "Deploy of $TAG FAILED — initiating automatic rollback" >&2
  dc_tags "$TAG" "$BACKEND_TAG" "$FRONTEND_TAG" "$INGEST_TAG" logs --tail 40 backend market-ingest frontend >&2 || true
  if [ -f "$TMP/prev-docker-compose.yml" ]; then
    cp "$TMP/prev-docker-compose.yml" "$BASE/docker-compose.yml"
  fi
  if [ -n "$PREV_BACKEND_TAG" ] && [ -n "$PREV_FRONTEND_TAG" ] && [ -n "$PREV_INGEST_TAG" ]; then
    echo "Rolling back stack to prev=${PREV:-$PREV_BACKEND_TAG} (backend=$PREV_BACKEND_TAG frontend=$PREV_FRONTEND_TAG ingest=$PREV_INGEST_TAG)" >&2
    dc_tags "${PREV:-$PREV_BACKEND_TAG}" "$PREV_BACKEND_TAG" "$PREV_FRONTEND_TAG" "$PREV_INGEST_TAG" \
      up -d --no-build --remove-orphans --wait --wait-timeout 150 || true
  fi
  if [ "$PROXY_WAS_ACTIVE" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
    echo "Restoring temporary $PROXY_SOCKET after rollback" >&2
    run_privileged systemctl start "$PROXY_SOCKET" || true
  fi
}

stack_running_on_resolved_images() {
  local cname expected_img actual_status actual_img
  for pair in \
    "terminal-frontend=huseynovlar-terminal-frontend:${FRONTEND_TAG}" \
    "terminal-backend=huseynovlar-terminal-backend:${BACKEND_TAG}" \
    "terminal-worker=huseynovlar-terminal-backend:${BACKEND_TAG}" \
    "terminal-freellmapi=huseynovlar-terminal-backend:${BACKEND_TAG}" \
    "terminal-market-ingest=huseynovlar-terminal-backend:${INGEST_TAG}" \
    "terminal-postgres=" \
    "terminal-redis=" \
    "terminal-docker-proxy="; do
    cname="${pair%%=*}"
    expected_img="${pair#*=}"
    actual_status="$(docker inspect --format='{{.State.Status}}' "$cname" 2>/dev/null || echo missing)"
    if [ "$actual_status" != "running" ]; then
      return 1
    fi
    if [ -n "$expected_img" ]; then
      actual_img="$(docker inspect --format='{{.Config.Image}}' "$cname" 2>/dev/null || true)"
      if [ "$actual_img" != "$expected_img" ]; then
        return 1
      fi
    fi
  done
  return 0
}

apply_compose_stack() {
  if [ "$MANIFEST_BE_BUILT" = "0" ] && [ "$MANIFEST_FE_BUILT" = "0" ] && \
     [ "$BACKEND_TAG" = "$PREV_BACKEND_TAG" ] && [ "$FRONTEND_TAG" = "$PREV_FRONTEND_TAG" ] && \
     [ "$INGEST_TAG" = "$PREV_INGEST_TAG" ] && [ "$COMPOSE_CHANGED" -eq 0 ] && \
     stack_running_on_resolved_images; then
    echo "INFO: No app images or compose definition changed and all stack containers are running on verified tags; skipping docker compose up (zero container restarts)."
    return 0
  fi
  dc_tags "$TAG" "$BACKEND_TAG" "$FRONTEND_TAG" "$INGEST_TAG" up -d --no-build --remove-orphans --wait --wait-timeout 150
}

if apply_compose_stack && verify_private_ingest; then
  atomic_write "$BASE/previous_tag" "$PREV"
  atomic_write "$BASE/current_tag" "$TAG"
  atomic_write "$BASE/backend_tag" "$BACKEND_TAG"
  atomic_write "$BASE/frontend_tag" "$FRONTEND_TAG"
  atomic_write "$MARKET_INGEST_TAG_FILE" "$INGEST_TAG"
  [ -n "$COMMIT_EPOCH" ] && atomic_write "$BASE/current_commit_epoch" "$COMMIT_EPOCH"
  if [ -f "$TMP/market_ingest.sha256" ]; then
    cp "$TMP/market_ingest.sha256" "${MARKET_INGEST_HASH_FILE}.tmp.$$"
    mv -f "${MARKET_INGEST_HASH_FILE}.tmp.$$" "$MARKET_INGEST_HASH_FILE"
  fi
  echo "Deployed huseynovlar-terminal:$TAG (backend=$BACKEND_TAG frontend=$FRONTEND_TAG ingest=$INGEST_TAG, bind=$BIND_IP)"

  # -------------------------------------------------------------------------
  # 5. Stage verified deploy.sh for admin-controlled promotion (zero privilege escalation)
  # -------------------------------------------------------------------------
  if [ -f "$TMP/deploy.sh" ] && [ -n "$MANIFEST_DEPLOY_SHA" ]; then
    STAGED_DIR="$BASE/staged-deploy"
    mkdir -p "$STAGED_DIR"
    cp "$TMP/deploy.sh" "$STAGED_DIR/deploy.sh.tmp.$$"
    mv -f "$STAGED_DIR/deploy.sh.tmp.$$" "$STAGED_DIR/deploy.sh"
    cp "$TMP/release-manifest.json" "$STAGED_DIR/release-manifest.json.tmp.$$"
    mv -f "$STAGED_DIR/release-manifest.json.tmp.$$" "$STAGED_DIR/release-manifest.json"
    atomic_write "$STAGED_DIR/deploy.sh.sha256" "${MANIFEST_DEPLOY_SHA}  deploy.sh"
    INSTALLED_SHA="$(sha256sum /usr/local/bin/huseynovlar-terminal-deploy 2>/dev/null | awk '{print $1}' || true)"
    if [ -n "$INSTALLED_SHA" ] && [ "$INSTALLED_SHA" != "$MANIFEST_DEPLOY_SHA" ]; then
      echo "INFO: Verified deploy.sh updated in release $TAG (installed=${INSTALLED_SHA:0:12} -> staged=${MANIFEST_DEPLOY_SHA:0:12})."
      echo "INFO: Promote atomically as admin: sudo /usr/local/sbin/huseynovlar-install-deploy-script --from-staged --expected-sha256 $MANIFEST_DEPLOY_SHA"
    fi
  fi

  # -------------------------------------------------------------------------
  # 6. Post-success cleanup: disable & remove legacy temporary proxy files
  # -------------------------------------------------------------------------
  if [ "$PROXY_WAS_ACTIVE" -eq 1 ] || [ "$PROXY_FILES_PRESENT" -eq 1 ]; then
    if run_privileged systemctl disable "$PROXY_SOCKET" "$PROXY_SERVICE" 2>/dev/null || true; then
      if run_privileged rm -f \
        "/etc/systemd/system/$PROXY_SOCKET" \
        "/etc/systemd/system/$PROXY_SERVICE" \
        "/usr/local/bin/terminal-ingest-proxy" && run_privileged systemctl daemon-reload; then
        echo "Removed legacy temporary terminal-ingest-proxy unit and binary."
      else
        echo "WARN: Deployed cleanly, but automatic removal of temporary proxy files requires root." >&2
      fi
    fi
  fi

  # -------------------------------------------------------------------------
  # 7. Staged MT5 Feeder rollout (SHA256-verified, restarts market-feeder ONLY if code changed)
  # -------------------------------------------------------------------------
  if [ -d "$TMP/mt5_feeder" ] && [ -f "$TMP/deploy-feeder.sh" ]; then
    FEEDER_COMMIT="$(cat "$TMP/mt5_feeder.commit_sha" 2>/dev/null || echo "$TAG")"
    BACKEND_PRIVATE_BIND_IP="$BIND_IP" \
    BACKEND_HEALTHZ_URL="http://${BIND_IP}:8000/healthz" \
    MT5_FEEDER_FEED_STATUS_URL="http://${BIND_IP}:8001/api/v1/mt5-feed/status" \
      bash "$TMP/deploy-feeder.sh" "$TMP/mt5_feeder" "$TMP/mt5_feeder.sha256" "$FEEDER_COMMIT" || \
      echo "WARN: Staged mt5_feeder rollout skipped/failed (backend deploy succeeded)." >&2
  fi
else
  rollback_deploy
  exit 1
fi

# Prune only stale old images (keep last 5 tags per repo, NEVER remove active or previous rollback tags)
for repo in huseynovlar-terminal-backend huseynovlar-terminal-frontend; do
  docker images "$repo" --format '{{.Tag}}' | tail -n +6 | while read -r t; do
    if [ "$t" != "$BACKEND_TAG" ] && [ "$t" != "$FRONTEND_TAG" ] && [ "$t" != "$INGEST_TAG" ] && \
       [ "$t" != "$PREV_BACKEND_TAG" ] && [ "$t" != "$PREV_FRONTEND_TAG" ] && [ "$t" != "$PREV_INGEST_TAG" ]; then
      docker rmi "$repo:$t" >/dev/null 2>&1 || true
    fi
  done
done
