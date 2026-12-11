#!/usr/bin/env python3
"""Summarize demo evidence locally. Output excludes money, tickets and account numbers."""

import argparse
import json
import re
import sys
from datetime import datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path

from demo_acceptance import (
    CASES,
    demo_config,
    demo_plan,
    private_state,
    probe_diagnostic,
    read_json,
    stamp,
)

AMOUNTS = {
    "balance": "reported_balance", "credit": "reported_credit", "equity": "equity",
    "margin": "margin", "free_margin": "free_margin", "margin_level": "margin_level", "floating_pnl": "floating_pnl",
}
RECORDS = {
    "positions": "unverified_positions", "pending_orders": "unverified_pending_orders",
    "deals": "unverified_deals", "historical_orders": "unverified_historical_orders",
}
RESULTS = {"PASS", "FAIL", "BLOCKED", "UNVERIFIED"}
OPERATOR_CHECKS = (
    "isolated_environment_and_egress", "registration_and_lifecycle", "field_reconciliation",
    "no_stage7_or_ledger_writes", "final_cleanup",
)


def read_optional(path):
    return read_json(path) if path.is_file() else {}


def time(value):
    return datetime.fromisoformat(value)


def compare_amounts(account, reference):
    if not account or not reference:
        return dict.fromkeys(AMOUNTS, "UNVERIFIED")
    matches_currency = account["currency"] == reference["currency"]
    timely = abs((time(account["observed_at"]) - time(reference["observed_at"])).total_seconds()) <= 30
    places = reference["currency_digits"]
    if not isinstance(places, int) or not 0 <= places <= 8:
        raise ValueError("invalid reference currency precision")
    unit = Decimal(1).scaleb(-places)
    result = {}
    for name, key in AMOUNTS.items():
        received, expected = account.get(key), reference.get(name)
        if received is None:
            result[name] = "BLOCKED"
        elif expected is None or not timely:
            result[name] = "UNVERIFIED"
        elif not matches_currency or account["currency_digits"] != places:
            result[name] = "FAIL"
        else:
            actual = Decimal(str(received))
            expected = Decimal(str(expected))
            if not actual.is_finite() or not expected.is_finite():
                raise ValueError("invalid amount")
            precision = Decimal("0.01") if name == "margin_level" else unit
            result[name] = "PASS" if actual.quantize(precision) == expected.quantize(precision) else "FAIL"
    return result


def ticket_counts(actual, expected):
    if actual is None or expected is None:
        return {"status": "UNVERIFIED"}
    tickets = [int(row["Ticket"]) for row in actual]
    reference = [int(ticket) for ticket in expected]
    if any(ticket <= 0 for ticket in tickets + reference):
        raise ValueError("invalid ticket")
    got, want = set(tickets), set(reference)
    ok = len(got) == len(tickets) and len(want) == len(reference) and got == want
    return {"status": "PASS" if ok else "FAIL", "observed": len(tickets), "reference": len(reference),
            "missing": len(want - got), "unexpected": len(got - want), "duplicates": len(tickets) - len(got)}


def compare_case(state, case, reference):
    result = read_optional(state / f"{case}.result.json")
    evidence = read_optional(state / f"{case}.evidence.json")
    account, history = evidence.get("account", {}), evidence.get("history", {})
    access = account.get("broker_access", {})
    role = case.split("-")[1]
    outcome = result.get("outcome")
    diagnostic = probe_diagnostic(result.get("diagnostic"))
    checks = {"authentication": "UNVERIFIED", "investor_mode": "UNVERIFIED"}
    if role != "wrong":
        checks.update(response_binding="UNVERIFIED", publication_closed="UNVERIFIED", server_company="UNVERIFIED")
    if outcome:
        expected = "LOGIN_REJECTED" if role == "wrong" else "CAPTURED"
        checks["authentication"] = "BLOCKED" if outcome == "ERROR" else (
            "PASS" if outcome == expected and bool(account) == (role != "wrong") else "FAIL")
        if outcome == "LOGIN_REJECTED" and not (
            diagnostic and diagnostic["stage"] == "login" and diagnostic["class"] == "login_rejected"
            and diagnostic.get("command") == 28 and diagnostic.get("status") == 3
        ):
            checks["authentication"] = "FAIL"
    journal = reference.get("journal_investor")
    if access and role != "wrong" and type(journal) is bool:
        bit = bool(access["flags"] & 0x0008)
        ok = access["account_kind"] == 1 and bit == access["investor_mode"] == journal == (role == "investor")
        checks["investor_mode"] = "PASS" if ok else "FAIL"
    if account:
        first, current, counters = (
            evidence.get("initial_account_observation", {}), account.get("account_observation", {}),
            evidence.get("wire", {}),
        )
        flags = access.get("flags")
        generation = current.get("generation")
        checks["response_binding"] = "PASS" if (
            type(generation) is int and generation > 0 and generation == first.get("generation") == counters.get("generation")
            and type(flags) is int and flags == first.get("wire_flags") == current.get("wire_flags")
            and access.get("investor_mode") is bool(flags & 8)
        ) else "FAIL"
        checks["publication_closed"] = "PASS" if account["investor_access"] == "INVESTOR_ACCESS_UNVERIFIED" else "FAIL"
    if reference.get("server") and reference.get("company") and account:
        matching = account["broker_server"] == reference["server"] and account["broker_company"] == reference["company"]
        checks["server_company"] = "PASS" if matching else "FAIL"
    records = {}
    for field, key in RECORDS.items():
        source = history if field in ("deals", "historical_orders") else account
        if source:
            records[field] = ticket_counts(source.get(key), reference.get(field))
    if history:
        bounds = reference.get("window")
        checks["history_window"] = "UNVERIFIED" if not bounds else (
            "PASS" if time(history["requested_from"]) == time(bounds["from"])
            and time(history["requested_until"]) == time(bounds["until"]) else "FAIL")
        if checks["history_window"] != "PASS":
            for field in ("deals", "historical_orders"):
                records[field] = {"status": checks["history_window"]}
    login_reply = account.get("login_reply", {})
    server_build = account.get("broker_server_build")
    return {"checks": checks, "amounts": compare_amounts(account, reference.get("snapshot", {})) if account else {},
            "tickets": records, "server_build": server_build if type(server_build) is int and 0 <= server_build < 2**32 else None,
            "flags_hex": f"0x{access['flags']:08x}" if access else None,
            "diagnostic": diagnostic,
            "wire": {key: counters[key] for key in ("generation", "received_frames", "unsolicited_frames")
                     if account and type(counters.get(key)) is int},
            "account_body_bytes": current.get("body_bytes") if account and type(current.get("body_bytes")) is int else None,
            "login_reply": {
                **({"bytes": login_reply["bytes"]} if type(login_reply.get("bytes")) is int else {}),
                **({"trailing_u64": login_reply["trailing_u64"]} if login_reply.get("trailing_u64") in
                   ("unavailable", "zero", "matches_request", "differs_from_request") else {}),
            }}


def overlap(state, alias):
    left = read_optional(state / f"{alias}-investor-w1.evidence.json").get("history", {})
    right = read_optional(state / f"{alias}-investor-w2.evidence.json").get("history", {})
    if not left or not right:
        return {"status": "UNVERIFIED"}
    start = max(time(page["requested_from"]) for page in (left, right))
    end = min(time(page["requested_until"]) for page in (left, right))
    if start >= end:
        return {"status": "FAIL"}
    result = {}
    for key, timestamp in (("unverified_deals", "Time"), ("unverified_historical_orders", "TimeDone")):
        observations = []
        for page in (left, right):
            rows = page.get(key)
            if rows is None:
                break
            observations.append({row["Ticket"]: row for row in rows
                                 if row.get(timestamp) and start <= time(row[timestamp]) < end})
        result[key] = "UNVERIFIED"
        if len(observations) == 2 and any(observations):
            result[key] = "PASS" if observations[0] == observations[1] else "FAIL"
    return result


def nonempty_history(cases, overlaps, alias):
    status = {}
    for category in ("deals", "historical_orders"):
        samples = [cases[f"{alias}-investor-{window}"]["tickets"].get(category, {}) for window in ("w1", "w2")]
        checks = [sample.get("status", "UNVERIFIED") for sample in samples]
        checks.append(overlaps[alias].get(RECORDS[category], "UNVERIFIED"))
        if "FAIL" in checks:
            status[category] = "FAIL"
        elif all(check == "PASS" for check in checks) and all(sample.get("observed", 0) > 0 for sample in samples):
            status[category] = "PASS"
        else:
            status[category] = "UNVERIFIED"
    return status


def report(state):
    aliases = demo_plan(state, demo_config(state))["demo_accounts"]
    references = read_optional(state / "reference.json")
    observed_runtime = read_optional(state / "runtime-acceptance.json")
    observed_operator = read_optional(state / "operator-checks.json")
    runtime = {key: observed_runtime.get(key, "UNVERIFIED") for key in ("runtime", "rollback", "cleanup")}
    operator = {key: observed_operator.get(key, "UNVERIFIED") for key in OPERATOR_CHECKS}
    observation = read_optional(state / "live-observation.json")
    final = read_optional(state / "runtime-final.json")
    cleanup = read_optional(state / "final-cleanup.json")
    runtime.update(live_pool="UNVERIFIED", final_status="UNVERIFIED", final_cleanup=cleanup.get("status", "UNVERIFIED"))
    operator["final_cleanup"] = runtime["final_cleanup"]
    audit = read_optional(state / "stand-audit.json")
    if audit:
        operator["no_stage7_or_ledger_writes"] = audit["status"]
    for name, sample in (("live_pool", observation), ("final_status", final)):
        if not sample:
            continue
        pool = sample.get("pool", {})
        good = ((sample.get("healthz"), sample.get("readyz"), sample.get("status")) == (200, 503, 200)
                and pool.get("published_snapshots") == pool.get("accepted_history_windows") == 0)
        if name == "live_pool":
            captures = pool.get("captures")
            good = (good and pool.get("directory_available") is True and pool.get("active") == len(aliases)
                    and type(captures) is int and captures >= len(aliases))
        runtime[name] = "PASS" if good else "FAIL"
    if not all(value in RESULTS for value in (*runtime.values(), *operator.values())):
        raise ValueError("invalid acceptance status")
    cases = {case: compare_case(state, case, references.get(case, {})) for case in CASES
             if case.split("-", 1)[0] in aliases}
    auth_and_roles = [
        case["checks"][key] for name, case in cases.items()
        for key in (("authentication",) if name.endswith("-wrong") else
                    ("authentication", "investor_mode", "response_binding", "publication_closed", "server_company"))
    ]
    distinct = {alias: "PASS" if read_optional(state / f"{alias}-credential-matrix.json").get("distinct") is True
                else "BLOCKED" for alias in aliases}
    gates = [*runtime.values(), *operator.values(), *auth_and_roles, *distinct.values()]
    case_checks = [value for case in cases.values() for value in (*case["checks"].values(), *case["amounts"].values())]
    case_checks.extend(record["status"] for case in cases.values() for record in case["tickets"].values())
    overlaps = {alias: overlap(state, alias) for alias in aliases}
    history = {alias: nonempty_history(cases, overlaps, alias) for alias in aliases}
    overlap_checks = [value for item in overlaps.values() for value in item.values()]
    all_checks = gates + case_checks + overlap_checks
    diagnostic = ("FAIL" if "FAIL" in all_checks else "PASS" if all(value == "PASS" for value in gates)
                  else "BLOCKED" if "BLOCKED" in gates else "UNVERIFIED")
    check = observed_runtime.get("status", {})
    pool = check.get("pool", {})
    container = {name: check.get(name) for name in ("healthz", "readyz", "status") if type(check.get(name)) is int}
    container.update({name: pool[name] for name in ("published_snapshots", "accepted_history_windows")
                      if type(pool.get(name)) is int})
    live_pool = {name: observation.get("pool", {})[name]
                 for name in ("active", "attempts", "captures", "history_pages", "history_records", "history_errors")
                 if type(observation.get("pool", {}).get(name)) is int}
    build = read_optional(state / "build.json")
    build = {key: build[key] for key, pattern in {
        "git_base": r"[0-9a-f]{40}", "git_tree": r"[0-9a-f]{40}", "source_sha256": r"[0-9a-f]{64}",
        "revision": r"[0-9a-f]{12}-[0-9a-f]{16}", "image_id": r"sha256:[0-9a-f]{64}",
        "platform": r"linux/(amd64|arm64)", "probe_sha256": r"[0-9a-f]{64}",
    }.items() if isinstance(build.get(key), str) and re.fullmatch(pattern, build[key])}
    stand = {name: read_optional(state / f"stand-{name}.json").get("status", "UNVERIFIED")
             for name in ("bootstrap", "audit", "shutdown")}
    if not all(status in RESULTS for status in stand.values()):
        raise ValueError("invalid isolated stand status")
    if (stand["bootstrap"] == "PASS" and build.get("git_tree") !=
            read_optional(state / "stand-bootstrap.json").get("git_tree")):
        stand["bootstrap"] = "FAIL"
    return {"schema_version": 4, "utc": stamp(), "build": build,
            "diagnostic_acceptance": diagnostic, "runtime": runtime, "operator_checks": operator,
            "stand": stand, "container": container, "live_pool": live_pool,
            "credential_roles_distinct": distinct,
            "multi_account_isolation": operator["registration_and_lifecycle"] if len(aliases) == 2 else "BLOCKED",
            "same_session_identity": "BLOCKED", "financial_publication_and_ledger": "BLOCKED",
            "real_account_acceptance": "BLOCKED", "cases": cases, "overlap": overlaps,
            "nonempty_history_reference": history}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", type=Path)
    try:
        print(json.dumps(report(private_state(parser.parse_args().state)), indent=2))
    except (ValueError, KeyError, TypeError, OSError, InvalidOperation):
        sys.exit("Unable to report. Check the private evidence and reference format.")
