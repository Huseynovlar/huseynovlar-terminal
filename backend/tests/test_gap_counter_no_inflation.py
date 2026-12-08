import importlib

r = importlib.import_module("app.modules.mt5_feed.router")


def _svc():
    for name in ["MT5FeedManager"]:
        obj = getattr(r, name)
        if isinstance(obj, type) and hasattr(obj, "_advance_durable_ack"):
            o = object.__new__(obj)
            o._durable_acked_seq = {}
            o._pending_ooo_seqs = {}
            o._ooo_max_seq = {}
            o._duplicate_events_count = 0
            o._gaps_reported_count = 0
            o._ooo_buffered_count = 0
            return o
    raise AssertionError("service class not found")


def test_single_hole_counts_once_not_per_tick():
    s = _svc()
    k = ("f", "e", "XAU")
    s._advance_durable_ack(*k, 1)
    for q in range(3, 53):  # hole at 2, then 50 ticks above it
        s._advance_durable_ack(*k, q)
    assert s._gaps_reported_count == 1
    assert s._ooo_buffered_count == 50
    s._advance_durable_ack(*k, 2)
    assert s._durable_acked_seq[k] == 52


def test_second_distinct_hole_is_counted():
    s = _svc()
    k = ("f", "e", "XAU")
    s._advance_durable_ack(*k, 1)
    s._advance_durable_ack(*k, 3)
    s._advance_durable_ack(*k, 4)
    s._advance_durable_ack(*k, 10)
    assert s._gaps_reported_count == 2
