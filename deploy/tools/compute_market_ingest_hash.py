#!/usr/bin/env python3
"""Compute a deterministic SHA256 fingerprint for the Independent Market Ingest service.

Includes:
  - `backend/app/ingest_service.py` and all files under `backend/app/modules/mt5_feed/`
  - ALL transitive local Python imports (`app.*` and relative imports) discovered via AST
  - Shared runtime/build files: `backend/requirements.txt`, `backend/Dockerfile`,
    `.dockerignore`, `deploy/network.env`, all files under `config/`, and the
    `market-ingest` service block from `deploy/docker-compose.yml`.

If any entry file cannot be parsed, fails loudly (non-zero exit) so CI never silently
skips a Market Ingest rebuild on broken inputs.
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import re
import sys
from pathlib import Path


def _resolve_module_paths(backend_root: Path, module_name: str) -> list[Path]:
    parts = [p for p in module_name.split(".") if p]
    if not parts or parts[0] != "app":
        return []
    out: list[Path] = []
    # Include package __init__.py files along the import chain
    cur = backend_root
    for part in parts[:-1]:
        cur = cur / part
        init_py = cur / "__init__.py"
        if init_py.is_file():
            out.append(init_py)
    mod_file = backend_root.joinpath(*parts).with_suffix(".py")
    pkg_init = backend_root.joinpath(*parts, "__init__.py")
    if mod_file.is_file():
        out.append(mod_file)
    if pkg_init.is_file():
        out.append(pkg_init)
    return out


def _resolve_relative_module(backend_root: Path, current_file: Path, level: int, module: str | None) -> str | None:
    rel_parts = list(current_file.relative_to(backend_root).parts)
    # Strip filename; go up (level - 1) packages
    pkg_parts = rel_parts[:-1]
    up = max(0, level - 1)
    if up > len(pkg_parts):
        return None
    base = pkg_parts[: len(pkg_parts) - up]
    if module:
        base.extend(module.split("."))
    return ".".join(base) if base else None


def _collect_transitive_py(repo_root: Path) -> set[Path]:
    backend_root = repo_root / "backend"
    seeds: list[Path] = [backend_root / "app" / "ingest_service.py"]
    mt5_feed_dir = backend_root / "app" / "modules" / "mt5_feed"
    if mt5_feed_dir.is_dir():
        seeds.extend(sorted(mt5_feed_dir.rglob("*.py")))

    seen: set[Path] = set()
    queue: list[Path] = [p for p in seeds if p.is_file()]
    if not queue:
        raise RuntimeError("No Market Ingest entrypoints found under backend/app/")

    while queue:
        f = queue.pop()
        if f in seen or not f.is_file():
            continue
        seen.add(f)
        tree = ast.parse(f.read_text(encoding="utf-8"), filename=str(f))
        for node in ast.walk(tree):
            candidates: list[str] = []
            if isinstance(node, ast.Import):
                candidates.extend(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                if node.level and node.level > 0:
                    resolved = _resolve_relative_module(backend_root, f, node.level, node.module)
                    if resolved:
                        candidates.append(resolved)
                        for alias in node.names:
                            if alias.name != "*":
                                candidates.append(f"{resolved}.{alias.name}")
                elif node.module:
                    candidates.append(node.module)
                    for alias in node.names:
                        if alias.name != "*":
                            candidates.append(f"{node.module}.{alias.name}")
            for mod in candidates:
                for target in _resolve_module_paths(backend_root, mod):
                    if target not in seen:
                        queue.append(target)
    return seen


def _extract_market_ingest_compose_section(compose_path: Path) -> bytes:
    """Extract the `market-ingest:` service block from docker-compose.yml (or full file fallback)."""
    raw = compose_path.read_text(encoding="utf-8")
    lines = raw.splitlines(keepends=True)
    capturing = False
    block: list[str] = []
    for line in lines:
        if not capturing:
            if re.match(r"^  market-ingest:\s*$", line):
                capturing = True
                block.append(line)
        else:
            # Stop at next top-level or service-level (2-space indented) YAML key
            if re.match(r"^(?:[A-Za-z0-9_-]+:|  [A-Za-z0-9_-]+:)", line):
                break
            block.append(line)
    if block:
        return "".join(block).encode("utf-8")
    return raw.encode("utf-8")


def compute_hash(repo_root: Path, *, verbose: bool = False) -> str:
    files = _collect_transitive_py(repo_root)

    # Always include build/dependency/config inputs that affect the Market Ingest container
    fixed_files = [
        repo_root / "backend" / "requirements.txt",
        repo_root / "backend" / "Dockerfile",
        repo_root / ".dockerignore",
        repo_root / "deploy" / "network.env",
    ]
    for p in fixed_files:
        if p.is_file():
            files.add(p)

    config_dir = repo_root / "config"
    if config_dir.is_dir():
        for p in config_dir.rglob("*"):
            if p.is_file():
                files.add(p)

    entries: list[tuple[str, str]] = []
    for p in sorted(files, key=lambda x: x.relative_to(repo_root).as_posix()):
        rel = p.relative_to(repo_root).as_posix()
        digest = hashlib.sha256(p.read_bytes()).hexdigest()
        entries.append((rel, digest))

    compose_path = repo_root / "deploy" / "docker-compose.yml"
    if compose_path.is_file():
        sec_bytes = _extract_market_ingest_compose_section(compose_path)
        entries.append(("deploy/docker-compose.yml#market-ingest", hashlib.sha256(sec_bytes).hexdigest()))

    entries.sort(key=lambda item: item[0])
    manifest_bytes = "".join(f"{digest}  {rel}\n" for rel, digest in entries).encode("utf-8")
    final_hash = hashlib.sha256(manifest_bytes).hexdigest()

    if verbose:
        print(f"[market-ingest-hash] {len(entries)} inputs -> {final_hash}", file=sys.stderr)
        for rel, digest in entries:
            print(f"  {digest[:12]}  {rel}", file=sys.stderr)
    return final_hash


def main() -> int:
    parser = argparse.ArgumentParser(description="Compute transitive Market Ingest dependency SHA256.")
    parser.add_argument("--repo-root", default=".", help="Repository root path (default: .)")
    parser.add_argument("--verbose", action="store_true", help="Print all hashed inputs to stderr")
    args = parser.parse_args()
    repo_root = Path(args.repo_root).resolve()
    print(compute_hash(repo_root, verbose=args.verbose))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
