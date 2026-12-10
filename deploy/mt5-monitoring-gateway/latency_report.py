"""Summarize JSONL capture and delivery samples. The rolling window ends at the last recorded sample."""

import json
import math
import sys
from collections import defaultdict

METRICS = {
    "monitor_ack", "monitor_capture_ack", "monitor_db_commit", "monitor_ipc",
    "monitor_redis_publish", "monitor_ui_commit", "monitor_queue_wait",
}
LANES = ("live", "backfill", "replay")


def distribution(samples):
    values = sorted(samples)
    result = {"count": len(values)}
    for q in (50, 95, 99):
        result[f"p{q}_ms"] = values[math.ceil(len(values) * q / 100) - 1] if values else None
    return result


def summarize(lines):
    samples = defaultdict(list)
    stages = defaultdict(list)
    latest = 0
    for line in lines:
        # A standard application logger may prefix its structured message with level and time.
        try:
            item = json.loads(line[line.index("{"):])
        except ValueError:
            continue
        if not isinstance(item, dict) or item.get("metric") not in METRICS:
            continue
        lane, latency = item.get("lane"), item.get("latency_ms")
        if lane not in LANES or not isinstance(latency, (int, float)) or not math.isfinite(latency) or latency < 0:
            continue
        metric = item["metric"]
        if metric in {"monitor_ack", "monitor_capture_ack"}:
            samples[lane].append(latency)
        at = item.get("at_ms")
        if isinstance(at, int):
            latest = max(latest, at)
            stages[(metric, lane)].append((at, latency))
    result = {lane: distribution(samples[lane]) for lane in LANES}
    result["stages"] = [
        {"metric": key, "lane": lane, "trial": distribution(v for _, v in values),
         "last_60s": distribution(v for at, v in values if latest - 60000 < at <= latest)}
        for (key, lane), values in sorted(stages.items())
    ]
    return result


if __name__ == "__main__":
    print(json.dumps(summarize(sys.stdin), indent=2))
