#!/usr/bin/env python3
"""Render a digest-pinned disabled native candidate for offline release review."""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

from demo_acceptance import DemoError, read_json, require, run, stamp, write_private


def candidate(tree, report, image, expected_tree):
    require(re.fullmatch(r"[a-f0-9]{40}", tree) and tree == expected_tree,
            "checkout does not match the package tree")
    require(re.fullmatch(r"[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}", image),
            "supply an immutable registry image reference with its sha256 digest")
    require(report.get("schema_version") == 4 and report.get("build", {}).get("git_tree") == tree,
            "supply the r3 stand report for the exact candidate tree")
    require(report.get("diagnostic_acceptance") == "PASS" and set(report.get("stand", {})) ==
            {"bootstrap", "audit", "shutdown"} and all(value == "PASS" for value in report["stand"].values()),
            "the isolated stand and diagnostic acceptance must pass")
    require(report.get("container", {}).get("readyz") == 503
            and report.get("same_session_identity") == "BLOCKED"
            and report.get("financial_publication_and_ledger") == "BLOCKED"
            and report.get("real_account_acceptance") == "BLOCKED",
            "unexpected release evidence for this diagnostic gateway")
    return {
        "services": {"gateway": {"image": image, "profiles": ["native-account-candidate"], "restart": "no",
                                  "environment": {"NATIVE_MT5_ACCOUNT_ENABLED": "false"}}},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("expected_tree")
    parser.add_argument("image")
    parser.add_argument("output", type=Path, help="new private Compose override")
    args = parser.parse_args()
    try:
        run(["git", "diff", "--quiet", "--"])
        tree = run(["git", "write-tree"], capture=True).strip()
        compose = candidate(tree, read_json(args.report), args.image, args.expected_tree)
        write_private(args.output, compose)
        print(json.dumps({"utc": stamp(), "git_tree": tree, "native_cutover": "BLOCKED",
                          "compose_override": str(args.output)}))
    except (DemoError, OSError, ValueError, TypeError, subprocess.CalledProcessError) as error:
        sys.exit(str(error) if isinstance(error, DemoError) else "Unable to render the isolated release candidate")


if __name__ == "__main__":
    os.umask(0o077)
    main()
