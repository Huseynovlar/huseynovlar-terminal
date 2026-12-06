"""Single bridge/EA heartbeat resolver used by HTTP and WebSocket views."""

from datetime import UTC, datetime

from app.db.models import Robot, TradingAccount

BRIDGE_ONLINE_TTL_SEC = 90
CLOCK_SKEW_TOLERANCE_SEC = 30


def effective_robot_status(
    robot: Robot, account: TradingAccount | None, now: datetime | None = None, *, is_bridge: bool = False
) -> str:
    now = now or datetime.now(UTC)

    def fresh(value: datetime | None) -> bool:
        if value is None:
            return False
        aware = value if value.tzinfo else value.replace(tzinfo=UTC)
        age_sec = (now - aware).total_seconds()
        return -CLOCK_SKEW_TOLERANCE_SEC <= age_sec <= BRIDGE_ONLINE_TTL_SEC

    bridge_ok = bool(account and account.terminal_connected and fresh(account.last_heartbeat_at))
    if not bridge_ok:
        return "OFFLINE"
    if is_bridge:
        return "RUNNING"
    state = robot.live_state_json or {}
    raw = (robot.live_status or "").upper()
    if not robot.is_active or not account.algo_trading_enabled or state.get("trade_allowed") is False:
        return "STOPPED"
    if state.get("ea_active") is False or any(token in raw for token in ("STOP", "PAUS", "DISABL", "OFFLINE")):
        return "STOPPED"
    if not fresh(robot.last_heartbeat_at):
        return "STOPPED"
    return "RUNNING"
