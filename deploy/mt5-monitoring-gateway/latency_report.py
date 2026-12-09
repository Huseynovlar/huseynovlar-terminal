"""Summarize gateway JSONL samples from one capacity trial without external dependencies."""

import json
import math
import sys
from collections import defaultdict


def summarize(lines):
    samples = defaultdict(list)
    for line in lines:
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if not isinstance(item, dict) or item.get("metric") not in {"monitor_ack", "monitor_capture_ack"}:
            continue
        lane = item.get("lane")
        latency = item.get("latency_ms")
        if lane in {"live", "backfill", "replay"} and isinstance(latency, (int, float)) and math.isfinite(latency):
            samples[lane].append(latency)
    result = {}
    for lane in ("live", "backfill", "replay"):
        values = sorted(samples[lane])
        result[lane] = {"count": len(values)}
        for q in (50, 95, 99):
            result[lane][f"p{q}_ms"] = values[math.ceil(len(values) * q / 100) - 1] if values else None
    return result


if __name__ == "__main__":
    print(json.dumps(summarize(sys.stdin), indent=2))
