from decimal import Decimal

import pytest

from app.core.config import Settings
from app.core.database import Base
from app.modules.balance_ledger import schema_v1 as s
from app.modules.balance_ledger.domain import (
    Posting,
    TransferLeg,
    add,
    classify,
    external_flow,
    money,
    reconstruct,
    usd,
)


def test_disabled_and_migration_owned():
    assert not Settings(_env_file=None).balance_ledger_enabled
    assert set(s.metadata.tables).isdisjoint(Base.metadata.tables)


def test_exact_forward_backward_and_ambiguous_group():
    fee = Posting("entry", 1, money("-3.50"))
    close = Posting("close", 2, money("125"))
    p = reconstruct([close, fee], opening=money(1000), closing=money("1121.50"), complete=True)
    assert [r.after for r in p.rows] == [money("996.50"), money("1121.50")]
    assert p.status == "VERIFIED"
    late = Posting("late", 1, money("0.01"))
    p = reconstruct([close, fee, late], opening=money(1000), closing=None, complete=True)
    assert [r.before for r in p.rows] == [None, None, money("996.51")]
    p = reconstruct([Posting("out", 1, money(-200))], opening=None, closing=money(870), complete=True)
    assert p.rows[0].before == 1070
    assert add(add(money(1000), money("10.01")), money("-0.02")) == money("1009.99")


def test_anchors_require_independent_coverage():
    event = Posting("x", 1, money(10))
    assert reconstruct([event], opening=None, closing=None, complete=True).rows[0].after is None
    partial = reconstruct([event], opening=money(100), closing=money(110), complete=False)
    assert partial.status == "UNVERIFIED" and partial.rows[0].before is None
    mismatch = reconstruct([event], opening=money(100), closing=money("110.01"), complete=True)
    assert mismatch.status == "MISMATCH" and mismatch.difference == money("0.01")


@pytest.mark.parametrize("value", [None, True, 0.01, "NaN", "Infinity", "1e12", "1" + "0" * 26, "0." + "1" * 13])
def test_invalid_amount(value):
    with pytest.raises(ValueError):
        money(value)


def test_numeric_limits_and_fx():
    assert add(money("12345678901234567890123456.123456789012"), money("0.000000000001")) == Decimal(
        "12345678901234567890123456.123456789013"
    )
    assert usd(money("4305.99"), "USC") == Decimal("43.0599")
    assert usd(money(10), "EUR") is None


def test_mapping_and_perimeter():
    components = {"profit": money(125), "commission": money("-3.5"), "swap": money(0), "fee": money(0)}
    for entry in range(4):
        assert classify(0, entry, components) == ("TRADE_EXECUTION", money("121.50"))
    for deal_type in (3, 6, 999):
        assert classify(deal_type, 0, components)[1] is None
    a = TransferLeg("a", "EUR", money(-100), "b", "statement-pair-1")
    b = TransferLeg("b", "USD", money(108), "a", "statement-pair-1")
    assert external_flow(a, {"a"}) == -100
    assert external_flow(a, {"a", "b"}) == external_flow(b, {"a", "b"}) == 0
    assert external_flow(TransferLeg("a", "EUR", money(-100), None, None), {"a", "b"}) == -100


def test_historical_fx_requires_pair_source_and_valid_time():
    from app.modules.balance_ledger.domain import historical_usd

    quote = {
        "rate": "1.0512",
        "source": "statement",
        "booked_for_msc": 100,
        "as_of_msc": 99,
        "valid_until_msc": 100,
        "base": "EUR",
        "quote": "USD",
    }
    assert historical_usd(money(100), "EUR", 100, quote) == money("105.12")
    for wrong in ({"source": ""}, {"as_of_msc": 101}, {"valid_until_msc": 99}, {"base": "USD"}):
        assert historical_usd(money(100), "EUR", 100, quote | wrong) is None
    assert historical_usd(money(1), "USDT", 100, None) is None


def test_exact_chain_replays_both_ways_across_midnight():
    import random

    rng = random.Random(6001)
    events = [Posting(str(i), 1796860799999 + i, money(rng.randint(-20000, 20000)).scaleb(-2)) for i in range(500)]
    sequence = reconstruct(events, opening=money("1000"), closing=None, complete=True)
    rng.shuffle(events)
    reverse = reconstruct(events, opening=None, closing=sequence.rows[-1].after, complete=True)
    assert reverse == sequence
    for before, after in zip(sequence.rows, sequence.rows[1:], strict=False):
        assert before.after == after.before
