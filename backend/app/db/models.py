from __future__ import annotations

import uuid
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.database import Base


def _uuid() -> str:
    return str(uuid.uuid4())


def _utcnow() -> datetime:
    return datetime.now(UTC)


class User(Base):
    __tablename__ = "users"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    username: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    email: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[str] = mapped_column(String(24), nullable=False, default="ADMIN")  # ADMIN | OPERATOR | VIEWER
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)

    # Personal profile
    display_name: Mapped[str] = mapped_column(String(120), nullable=False, default="Owner")
    bio: Mapped[str] = mapped_column(Text, nullable=False, default="")
    avatar_url: Mapped[str] = mapped_column(Text, nullable=False, default="")
    social_links: Mapped[dict[str, str]] = mapped_column(JSON, nullable=False, default=dict)

    # 2FA TOTP (encrypted secret + hashed single-use backup codes)
    totp_secret_enc: Mapped[str | None] = mapped_column(Text, nullable=True)
    totp_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    totp_backup_hashes: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)

    # UI & Terminal preferences (sidebar, widgets, ticker, hotkeys, timezone, currency, language, density)
    preferences: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)

    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )

    webauthn_credentials: Mapped[list[WebAuthnCredential]] = relationship(
        back_populates="user", cascade="all, delete-orphan"
    )
    sessions: Mapped[list[UserSession]] = relationship(back_populates="user", cascade="all, delete-orphan")


class WebAuthnCredential(Base):
    """FIDO2 / WebAuthn Passkeys (Face ID, Touch ID, Windows Hello, YubiKey)."""

    __tablename__ = "webauthn_credentials"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    credential_id: Mapped[str] = mapped_column(String(512), unique=True, nullable=False)
    public_key: Mapped[str] = mapped_column(Text, nullable=False)
    sign_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    device_name: Mapped[str] = mapped_column(String(120), nullable=False, default="Passkey")
    transports: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    user: Mapped[User] = relationship(back_populates="webauthn_credentials")


class DesktopDeviceKey(Base):
    """Ed25519 device public key bound to OS Keychain (Touch ID / Windows Hello) for Tauri v2 Desktop."""

    __tablename__ = "desktop_device_keys"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    device_id: Mapped[str] = mapped_column(String(128), unique=True, nullable=False, index=True)
    public_key_b64: Mapped[str] = mapped_column(String(128), nullable=False)
    platform: Mapped[str] = mapped_column(String(32), nullable=False, default="macos")
    device_name: Mapped[str] = mapped_column(String(120), nullable=False, default="Huseynovlar Desktop")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class UserSession(Base):
    __tablename__ = "user_sessions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    refresh_token_hash: Mapped[str] = mapped_column(String(128), nullable=False, index=True)
    ip_address: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    user_agent: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    client_platform: Mapped[str] = mapped_column(String(24), nullable=False, default="web")  # app | web
    app_version: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    revoked: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)

    user: Mapped[User] = relationship(back_populates="sessions")


class AuditLog(Base):
    __tablename__ = "audit_logs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True
    )
    user_name: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    action: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    resource_type: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    resource_id: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    verification_method: Mapped[str] = mapped_column(
        String(32), nullable=False, default="Password"
    )  # Touch ID|2FA TOTP|Password
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="Успешно")  # Успешно | Отклонено
    client_type: Mapped[str] = mapped_column(String(24), nullable=False, default="Сайт")  # Приложение | Сайт
    ip_address: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    details: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    diff_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow, index=True)


class ExnessProfile(Base):
    """Universal MT5 Broker entity (Exness, IC Markets, Pepperstone, FTMO, Roboforex, etc.)."""

    __tablename__ = "exness_profiles"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    name: Mapped[str] = mapped_column(String(120), unique=True, nullable=False)
    short_tag: Mapped[str] = mapped_column(String(24), nullable=False, default="")
    color: Mapped[str] = mapped_column(String(16), nullable=False, default="#3B82F6")
    logo_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    external_api_key_enc: Mapped[str | None] = mapped_column(Text, nullable=True)
    external_api_secret_enc: Mapped[str | None] = mapped_column(Text, nullable=True)
    external_gateway_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    is_archived: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)

    accounts: Mapped[list[TradingAccount]] = relationship(back_populates="profile", cascade="all, delete-orphan")


Broker = ExnessProfile


class DockerContainer(Base):
    """Allowlisted MT5 / OS Docker containers managed via docker-socket-proxy."""

    __tablename__ = "docker_containers"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    container_name: Mapped[str] = mapped_column(String(128), unique=True, nullable=False)
    display_name: Mapped[str] = mapped_column(String(128), nullable=False)
    host_label: Mapped[str] = mapped_column(String(64), nullable=False, default="vps-main")
    is_restart_allowed: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    auto_heal_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    watchdog_threshold_sec: Mapped[int] = mapped_column(Integer, nullable=False, default=180)
    drop_token_prefix: Mapped[str | None] = mapped_column(String(16), nullable=True)
    drop_token_hash: Mapped[str | None] = mapped_column(String(128), nullable=True, index=True)
    drop_token_enc: Mapped[str | None] = mapped_column(Text, nullable=True)
    last_status: Mapped[str] = mapped_column(String(32), nullable=False, default="unknown")
    is_archived: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class AssetHub(Base):
    """Asset grouping (XAUUSD, USTEC, or Watchlist assets) with broker aliases, news tags, and macro drivers."""

    __tablename__ = "assets"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    code: Mapped[str] = mapped_column(String(32), unique=True, nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    group: Mapped[str] = mapped_column(String(48), nullable=False, default="other")
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="active")  # active | watchlist | archived
    color: Mapped[str] = mapped_column(String(16), nullable=False, default="#3B82F6")
    icon: Mapped[str] = mapped_column(String(32), nullable=False, default="activity")
    logo_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    category: Mapped[str] = mapped_column(String(32), nullable=False, default="macro")
    broker_symbols: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    news_tags: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    macro_drivers: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class TradingAccount(Base):
    """Exness MT5 account — supports multiple USD and USC accounts per asset inside one ExnessProfile."""

    __tablename__ = "trading_accounts"
    __table_args__ = (UniqueConstraint("mt5_login", "mt5_server", name="uq_account_login_server"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    profile_id: Mapped[str] = mapped_column(
        ForeignKey("exness_profiles.id", ondelete="CASCADE"), nullable=False, index=True
    )
    container_id: Mapped[str | None] = mapped_column(
        ForeignKey("docker_containers.id", ondelete="SET NULL"), nullable=True, index=True
    )
    primary_asset_id: Mapped[str | None] = mapped_column(
        ForeignKey("assets.id", ondelete="SET NULL"), nullable=True, index=True
    )

    name: Mapped[str] = mapped_column(String(120), nullable=False)
    platform: Mapped[str] = mapped_column(String(32), nullable=False, default="MT5")
    mt5_login: Mapped[str] = mapped_column(String(64), nullable=False)
    mt5_server: Mapped[str] = mapped_column(String(128), nullable=False)
    account_type: Mapped[str] = mapped_column(
        String(32), nullable=False, default="PRO"
    )  # STANDARD|PRO|RAW_SPREAD|ZERO|STANDARD_CENT
    currency: Mapped[str] = mapped_column(String(8), nullable=False, default="USD")  # USD | USC | EUR
    currency_divisor: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)  # 100.0 for USC, 1.0 for USD
    leverage: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    is_demo: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    is_archived: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)

    # Ingestion auth: SHA-256 hash + optional Fernet-encrypted copy for Setup Wizard .set pre-fill
    api_key_prefix: Mapped[str] = mapped_column(String(16), nullable=False)
    api_key_hash: Mapped[str] = mapped_column(String(128), unique=True, nullable=False, index=True)
    api_key_enc: Mapped[str | None] = mapped_column(Text, nullable=True)

    # Live terminal status
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    algo_trading_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    terminal_connected: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    last_ping_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_synced_deal_ticket: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    last_balance: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    last_equity: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    last_floating_pnl: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    last_margin_level: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)

    profile: Mapped[ExnessProfile] = relationship(back_populates="accounts")
    robots: Mapped[list[Robot]] = relationship(back_populates="account", cascade="all, delete-orphan")


class Robot(Base):
    """Trading robot / EA identified by MagicNumber on a specific MT5 account."""

    __tablename__ = "robots"
    __table_args__ = (UniqueConstraint("account_id", "magic_number", name="uq_robot_account_magic"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(
        ForeignKey("trading_accounts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    asset_id: Mapped[str | None] = mapped_column(
        ForeignKey("assets.id", ondelete="SET NULL"), nullable=True, index=True
    )
    magic_number: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    robot_type: Mapped[str] = mapped_column(String(16), nullable=False, default="EA")  # BRIDGE | EA
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    timeframe: Mapped[str] = mapped_column(String(24), nullable=False, default="")
    program_name: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    version: Mapped[str] = mapped_column(String(32), nullable=False, default="1.0")
    strategy_notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    params_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    live_status: Mapped[str] = mapped_column(String(64), nullable=False, default="IDLE")
    live_state_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    last_execution_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    is_archived: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)

    account: Mapped[TradingAccount] = relationship(back_populates="robots")


class SecretVaultEntry(Base):
    """Encrypted third-party integration keys (Google AI Gemini, Telegram Bot, Alerts Webhook)."""

    __tablename__ = "secret_vault"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value_enc: Mapped[str] = mapped_column(Text, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


class Deal(Base):
    """Idempotent MT5 trading deals (excludes DEAL_TYPE_BALANCE which goes to BalanceOperation)."""

    __tablename__ = "deals"
    __table_args__ = (UniqueConstraint("account_id", "mt5_deal_ticket", name="uq_deal_account_ticket"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    account_id: Mapped[str | None] = mapped_column(
        ForeignKey("trading_accounts.id", ondelete="SET NULL"), nullable=True, index=True
    )
    account_name_snapshot: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    mt5_login_snapshot: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    currency_snapshot: Mapped[str] = mapped_column(String(8), nullable=False, default="")
    currency_divisor_snapshot: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    mt5_deal_ticket: Mapped[int] = mapped_column(BigInteger, nullable=False)
    order_ticket: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    position_id: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, index=True)
    magic_number: Mapped[int | None] = mapped_column(
        BigInteger().evaluates_none(), nullable=True, default=0, index=True,
    )
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    deal_type: Mapped[int] = mapped_column(Integer, nullable=False, default=0)  # 0=BUY, 1=SELL
    entry_type: Mapped[int] = mapped_column(Integer, nullable=False, default=0)  # 0=IN, 1=OUT, 2=INOUT, 3=OUT_BY
    volume: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    price: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    requested_price: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    slippage_pts: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    slippage_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    spread_pts: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    exec_latency_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    commission: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    swap: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    profit: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    fee: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    net_profit: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    net_profit_usd: Mapped[float | None] = mapped_column(Float().evaluates_none(), nullable=True, default=0.0)
    comment: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    tags: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    time_msc: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)


class BalanceOperation(Base):
    """Deposits, withdrawals, internal transfers, and Exness Vault movements separated from trading PnL."""

    __tablename__ = "balance_operations"
    __table_args__ = (UniqueConstraint("account_id", "mt5_deal_ticket", name="uq_balop_account_ticket"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    account_id: Mapped[str | None] = mapped_column(
        ForeignKey("trading_accounts.id", ondelete="SET NULL"), nullable=True, index=True
    )
    account_name_snapshot: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    mt5_login_snapshot: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    currency_snapshot: Mapped[str] = mapped_column(String(8), nullable=False, default="")
    currency_divisor_snapshot: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    mt5_deal_ticket: Mapped[int] = mapped_column(BigInteger, nullable=False)
    op_kind: Mapped[str] = mapped_column(
        String(32), nullable=False, default="DEPOSIT"
    )  # DEPOSIT|WITHDRAWAL|INTERNAL_TRANSFER|EXNESS_VAULT|REBATE
    amount: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    amount_usd: Mapped[float | None] = mapped_column(Float().evaluates_none(), nullable=True, default=0.0)
    comment: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    is_manual: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    kind_overridden: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    time_msc: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)


class OpenPositionLive(Base):
    """Currently open positions per MT5 account with live MAE/MFE tracking."""

    __tablename__ = "open_positions_live"
    __table_args__ = (UniqueConstraint("account_id", "position_ticket", name="uq_openpos_account_ticket"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(
        ForeignKey("trading_accounts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    position_ticket: Mapped[int] = mapped_column(BigInteger, nullable=False)
    magic_number: Mapped[int | None] = mapped_column(BigInteger().evaluates_none(), nullable=True, default=0)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    side: Mapped[str] = mapped_column(String(8), nullable=False)  # BUY | SELL
    volume: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    open_price: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    current_price: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    sl: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    tp: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    swap: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    profit: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    profit_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    mae_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    mfe_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    open_time: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    comment: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class EquitySnapshot(Base):
    __tablename__ = "equity_snapshots"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(
        ForeignKey("trading_accounts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    balance_usd: Mapped[float] = mapped_column(Float, nullable=False)
    equity_usd: Mapped[float] = mapped_column(Float, nullable=False)
    floating_pnl_usd: Mapped[float] = mapped_column(Float, nullable=False)
    margin_level: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    open_positions_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    recorded_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow, index=True)


class MarketBar(Base):
    """Exact Exness MT5 OHLCV candles (M1, M5, M15, M30, H1, H4, D1, W1).

    Index audit note (Opt Wave 1):
    `uq_bar_sym_tf_time` creates a composite unique B-tree index on `(symbol, timeframe, bar_time)`,
    which already satisfies leftmost-prefix lookups on `(symbol)`, `(symbol, timeframe)`, and
    `(symbol, timeframe, bar_time)`. The standalone `ix_market_bars_symbol` and low-cardinality
    `ix_market_bars_timeframe` indexes are retained for migration compatibility and should only be
    dropped via a dedicated Alembic migration after checking `pg_stat_user_indexes`.
    """

    __tablename__ = "market_bars"
    __table_args__ = (UniqueConstraint("symbol", "timeframe", "bar_time", name="uq_bar_sym_tf_time"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    timeframe: Mapped[str] = mapped_column(String(8), nullable=False, index=True)
    bar_time: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    open: Mapped[float] = mapped_column(Float, nullable=False)
    high: Mapped[float] = mapped_column(Float, nullable=False)
    low: Mapped[float] = mapped_column(Float, nullable=False)
    close: Mapped[float] = mapped_column(Float, nullable=False)
    volume: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)


class MarketInstrumentV2(Base):
    """Provider-aware instrument identity registry (Master Spec Section 8, WP3).

    Additive V2 table; legacy `market_bars` remains untouched. Identity incorporates
    (provider_id, server_id, account_type, broker_symbol) so providers and symbol
    variants never collide.
    """

    __tablename__ = "market_instrument_v2"
    __table_args__ = (
        UniqueConstraint(
            "provider_id",
            "server_id",
            "account_type",
            "broker_symbol",
            name="uq_market_instrument_v2_identity",
        ),
    )

    instrument_id: Mapped[str] = mapped_column(String(160), primary_key=True)
    provider_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    server_id: Mapped[str] = mapped_column(String(128), nullable=False)
    account_type: Mapped[str] = mapped_column(String(64), nullable=False)
    broker_symbol: Mapped[str] = mapped_column(String(64), nullable=False)
    canonical_symbol: Mapped[str] = mapped_column(String(64), nullable=False, default="", index=True)
    metadata_json: Mapped[dict[str, Any]] = mapped_column("metadata", JSON, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


class MarketBarV2(Base):
    """Provider-isolated, high-precision OHLCV bars keyed by (instrument_id, timeframe, bar_open_ms).

    Uses Numeric(24, 10) for exact source precision, separates tick_volume from real_volume,
    and tracks revision / final / authoritative flags for reconciliation.
    """

    __tablename__ = "market_bar_v2"

    instrument_id: Mapped[str] = mapped_column(
        String(160),
        ForeignKey("market_instrument_v2.instrument_id", ondelete="CASCADE"),
        primary_key=True,
    )
    timeframe: Mapped[str] = mapped_column(String(16), primary_key=True)
    bar_open_ms: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    open: Mapped[Decimal] = mapped_column(Numeric(24, 10), nullable=False)
    high: Mapped[Decimal] = mapped_column(Numeric(24, 10), nullable=False)
    low: Mapped[Decimal] = mapped_column(Numeric(24, 10), nullable=False)
    close: Mapped[Decimal] = mapped_column(Numeric(24, 10), nullable=False)
    tick_volume: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    real_volume: Mapped[Decimal | None] = mapped_column(Numeric(24, 10), nullable=True)
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    final: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    authoritative: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)


class CapitalEpicMap(Base):
    """Persistent canonical symbol -> Capital.com epic cache (dynamic discovery via /api/v1/markets)."""

    __tablename__ = "capital_epic_map"

    symbol: Mapped[str] = mapped_column(String(32), primary_key=True)
    epic: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False, default="")
    instrument_type: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


class PendingCommand(Base):
    """Queued emergency Kill-Switch commands consumed by ExnessPanelBridge.mq5 if AllowRemoteClose=true."""

    __tablename__ = "pending_commands"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(
        ForeignKey("trading_accounts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    command: Mapped[str] = mapped_column(String(32), nullable=False)  # CLOSE_ALL | CLOSE_POSITION
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    consumed: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class NewsItem(Base):
    """Deduplicated global financial news with asset tags and Google Gemini AI metadata."""

    __tablename__ = "news_items"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    dedup_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    source: Mapped[str] = mapped_column(String(64), nullable=False)
    category: Mapped[str] = mapped_column(String(32), nullable=False, default="global")
    title: Mapped[str] = mapped_column(Text, nullable=False)
    url: Mapped[str] = mapped_column(Text, nullable=False, default="")
    summary: Mapped[str] = mapped_column(Text, nullable=False, default="")
    affected_assets: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    sentiment: Mapped[str] = mapped_column(String(16), nullable=False, default="neutral")  # bullish|bearish|neutral
    impact_score: Mapped[int] = mapped_column(Integer, nullable=False, default=5)
    is_breaking: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    corroborating_sources: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    verification_count: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    ai_summary: Mapped[str] = mapped_column(Text, nullable=False, default="")
    published_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow, index=True)


class EconomicEvent(Base):
    """High/Medium/Low impact macroeconomic calendar events."""

    __tablename__ = "economic_events"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    dedup_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    currency: Mapped[str] = mapped_column(String(8), nullable=False, index=True)
    impact: Mapped[str] = mapped_column(String(16), nullable=False, default="Medium")  # High|Medium|Low
    forecast: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    previous: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    event_time: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)


class AiBriefing(Base):
    """Stored Google Gemini AI briefings and portfolio risk analyses."""

    __tablename__ = "ai_briefings"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    kind: Mapped[str] = mapped_column(String(32), nullable=False, default="copilot")
    model_name: Mapped[str] = mapped_column(String(64), nullable=False, default="gemini-3.8-flash")
    prompt: Mapped[str] = mapped_column(Text, nullable=False, default="")
    response_md: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow, index=True)


class NewsSource(Base):
    """Database-backed registry of verified RSS / macro news sources."""

    __tablename__ = "news_sources"

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=_uuid)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    url: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    category: Mapped[str] = mapped_column(String(48), nullable=False, default="global")
    trust_tier: Mapped[str] = mapped_column(String(24), nullable=False, default="custom")  # tier_1|tier_2|custom
    is_verified: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    asset_tags: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    poll_interval_sec: Mapped[int] = mapped_column(Integer, nullable=False, default=300)
    last_polled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_error: Mapped[str] = mapped_column(Text, nullable=False, default="")
    article_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class ChartState(Base):
    """Server-persisted chart layout, drawings, indicators, and filters per user & symbol."""

    __tablename__ = "chart_states"
    __table_args__ = (UniqueConstraint("user_id", "symbol", name="uq_chart_state_user_symbol"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    symbol: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    timeframe: Mapped[str] = mapped_column(String(16), nullable=False, default="H1")
    indicators_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    drawings_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    filters_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


class WikiPage(Base):
    """Operational playbooks, runbooks, and trading desk documentation stored in Markdown."""

    __tablename__ = "wiki_pages"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    slug: Mapped[str] = mapped_column(String(120), unique=True, nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    category: Mapped[str] = mapped_column(String(64), nullable=False, default="runbook")
    content_md: Mapped[str] = mapped_column(Text, nullable=False, default="")
    is_pinned: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    updated_by: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


class StoredFile(Base):
    """Private, authenticated binary uploads (avatars) served via /api/v1/files/{id}."""

    __tablename__ = "stored_files"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    kind: Mapped[str] = mapped_column(String(32), nullable=False, default="avatar")
    filename: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    content_type: Mapped[str] = mapped_column(String(100), nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    data: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class WikiCategory(Base):
    """Editable wiki category registry (CRUD) with auto-generated slug."""

    __tablename__ = "wiki_categories"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    slug: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class MarketCache(Base):
    """Shared DB-backed cache between worker and backend for treemap, macro quotes, and market feeds."""

    __tablename__ = "market_cache"

    cache_key: Mapped[str] = mapped_column(String(128), primary_key=True)
    payload_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


class MarketTicker(Base):
    """Master directory of all available market tickers (Crypto, US Equities/ETFs, Forex, Metals, Indices)."""

    __tablename__ = "market_tickers"

    symbol: Mapped[str] = mapped_column(String(32), primary_key=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    asset_class: Mapped[str] = mapped_column(String(32), nullable=False, index=True, default="equities")
    exchange: Mapped[str] = mapped_column(String(64), nullable=False, default="GLOBAL")
    source: Mapped[str] = mapped_column(String(32), nullable=False, default="core")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


class UserDashboardLayout(Base):
    """Server-persisted 12-column custom Dashboard widget layouts and named presets per user."""

    __tablename__ = "user_dashboard_layouts"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    is_default: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    grid_version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    layout_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


class DiscoveredRobot(Base):
    """Staging queue for valid unknown EAs reported by MT5 Bridge (prevents phantom auto-insert into robots)."""

    __tablename__ = "discovered_robots"
    __table_args__ = (UniqueConstraint("account_id", "magic_number", name="uq_discovered_robot_account_magic"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(
        ForeignKey("trading_accounts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    magic_number: Mapped[int] = mapped_column(BigInteger, nullable=False)
    ea_name: Mapped[str] = mapped_column(String(120), nullable=False)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    timeframe: Mapped[str] = mapped_column(String(24), nullable=False, default="")
    discovery_source: Mapped[str] = mapped_column(String(32), nullable=False, default="ep_ipc")
    sample_state_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    first_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class IgnoredRobotMagic(Base):
    """Permanently ignored (account_id, magic_number) pairs that will never be suggested again."""

    __tablename__ = "ignored_robot_magics"
    __table_args__ = (UniqueConstraint("account_id", "magic_number", name="uq_ignored_magic_account_magic"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(
        ForeignKey("trading_accounts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    magic_number: Mapped[int] = mapped_column(BigInteger, nullable=False)
    reason: Mapped[str] = mapped_column(String(120), nullable=False, default="user_ignored")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class RobotBacktest(Base):
    """Parsed MT5 Strategy Tester backtest baseline for Live vs Backtest Drift and Portfolio Combiner."""

    __tablename__ = "robot_backtests"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    robot_id: Mapped[str | None] = mapped_column(ForeignKey("robots.id", ondelete="CASCADE"), nullable=True, index=True)
    label: Mapped[str] = mapped_column(String(160), nullable=False, default="")
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    filename: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    source_format: Mapped[str] = mapped_column(String(16), nullable=False, default="html")
    metrics_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    equity_curve_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    daily_returns_json: Mapped[dict[str, float]] = mapped_column(JSON, nullable=False, default=dict)
    drift_thresholds_json: Mapped[dict[str, float]] = mapped_column(JSON, nullable=False, default=dict)
    uploaded_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow, index=True)


class ManualPortfolio(Base):
    """External / Paper trading portfolios outside MT5 (Manual, Paper, IBKR Flex, Alpaca, Binance, Bybit, OKX)."""

    __tablename__ = "manual_portfolios"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    # MANUAL | PAPER | IBKR | ALPACA | CRYPTO
    kind: Mapped[str] = mapped_column(String(24), nullable=False, default="MANUAL")
    # MANUAL | PAPER | IBKR | ALPACA | BINANCE | BYBIT | OKX
    provider: Mapped[str] = mapped_column(String(24), nullable=False, default="MANUAL")
    portfolio_type: Mapped[str] = mapped_column(String(16), nullable=False, default="REAL")  # REAL | DEMO
    currency: Mapped[str] = mapped_column(String(8), nullable=False, default="USD")
    initial_cash_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    cash_balance_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    # Encrypted Read-Only API credentials (AES-256-GCM via VAULT_MASTER_KEY — never returned in plaintext)
    api_key_enc: Mapped[str | None] = mapped_column(Text, nullable=True)
    api_secret_enc: Mapped[str | None] = mapped_column(Text, nullable=True)
    api_extra_enc: Mapped[str | None] = mapped_column(Text, nullable=True)
    auto_sync_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    last_sync_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_sync_status: Mapped[str] = mapped_column(String(24), nullable=False, default="idle")  # idle | ok | error
    last_sync_error: Mapped[str] = mapped_column(Text, nullable=False, default="")
    is_archived: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class ManualPosition(Base):
    """Positions inside an external/manual or paper portfolio (stocks, ETFs, bonds, crypto, options)."""

    __tablename__ = "manual_positions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    portfolio_id: Mapped[str] = mapped_column(
        ForeignKey("manual_portfolios.id", ondelete="CASCADE"), nullable=False, index=True
    )
    symbol: Mapped[str] = mapped_column(String(48), nullable=False, index=True)
    asset_class: Mapped[str] = mapped_column(
        String(32), nullable=False, default="equity"
    )  # equity|etf|bond|crypto|option
    quantity: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    avg_price: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    current_price: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    commission_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    realized_pnl_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    # Option contract metadata (used when asset_class == "option")
    underlying_symbol: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    contract_symbol: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    option_type: Mapped[str] = mapped_column(String(12), nullable=False, default="")  # call | put
    side: Mapped[str] = mapped_column(String(12), nullable=False, default="long")  # long | short
    strike: Mapped[float | None] = mapped_column(Float, nullable=True, default=None)
    expiration_date: Mapped[str] = mapped_column(String(16), nullable=False, default="")  # YYYY-MM-DD
    multiplier: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)  # 100 for US equity/ETF, 1 for crypto
    avg_premium: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    acquired_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class ManualCashflow(Base):
    """Dated cashflows (deposits/withdrawals/dividends) for exact XIRR and TWR calculation."""

    __tablename__ = "manual_cashflows"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    portfolio_id: Mapped[str] = mapped_column(
        ForeignKey("manual_portfolios.id", ondelete="CASCADE"), nullable=False, index=True
    )
    kind: Mapped[str] = mapped_column(String(24), nullable=False, default="DEPOSIT")  # DEPOSIT|WITHDRAWAL|DIVIDEND
    amount_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    flow_date: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow, index=True)
    notes: Mapped[str] = mapped_column(Text, nullable=False, default="")


class AiInteraction(Base):
    """Persistent AI Inspector history stored in PostgreSQL (Section 4.3)."""

    __tablename__ = "ai_interactions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    created_at_utc: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, index=True
    )
    page_route: Mapped[str] = mapped_column(String(120), nullable=False, default="/dashboard", index=True)
    entity_label: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    provider_model: Mapped[str] = mapped_column(String(120), nullable=False, default="freellmapi")
    prompt_type: Mapped[str] = mapped_column(
        String(32), nullable=False, default="auto_summary"
    )  # auto_summary|user_question
    user_prompt: Mapped[str] = mapped_column(Text, nullable=False, default="")
    ai_response: Mapped[str] = mapped_column(Text, nullable=False, default="")
    context_snapshot_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    is_pinned: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, index=True)


class PersonalApiToken(Base):
    """Personal Read-Only API Tokens for Python scripts / Telegram bots (Section 6)."""

    __tablename__ = "personal_api_tokens"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    token_prefix: Mapped[str] = mapped_column(String(16), nullable=False)
    token_hash: Mapped[str] = mapped_column(String(128), unique=True, nullable=False, index=True)
    scope: Mapped[str] = mapped_column(String(32), nullable=False, default="read_only")
    is_revoked: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class DeskBrief(Base):
    """Automated & on-demand EOD/Weekly/Monthly Desk Briefs (Chunk 7 §4.10)."""

    __tablename__ = "desk_briefs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    period_type: Mapped[str] = mapped_column(
        String(16), nullable=False, default="daily", index=True
    )  # daily|weekly|monthly
    period_key: Mapped[str] = mapped_column(
        String(32), nullable=False, index=True
    )  # e.g. 2026-12-01, 2026-W49, 2026-12
    env_mode: Mapped[str] = mapped_column(String(16), nullable=False, default="live", index=True)
    broker_filter: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    account_filter: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    net_pnl_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    net_pnl_pct: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    max_intraday_dd_pct: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    winrate_pct: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    profit_factor: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    deals_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    commissions_swaps_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    avg_slippage_pts: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    payload_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    ai_summary: Mapped[str] = mapped_column(Text, nullable=False, default="")
    trader_notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    telegram_sent: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow, index=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class EtfHoldingCache(Base):
    """Cached SEC EDGAR Form N-PORT & custom CSV/XLSX ETF holdings (Chunk 7 §4.11)."""

    __tablename__ = "etf_holdings_cache"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, unique=True, index=True)
    fund_name: Mapped[str] = mapped_column(String(180), nullable=False, default="")
    source: Mapped[str] = mapped_column(String(32), nullable=False, default="SEC_NPORT")  # SEC_NPORT|CSV_IMPORT
    as_of_date: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    aum_usd: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    expense_ratio_pct: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    dividend_yield_pct: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    holdings_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class ScreenerPreset(Base):
    """Saved Custom Multi-Factor Screener presets (Chunk 7 §4.14)."""

    __tablename__ = "screener_presets"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    filters_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    auto_alert: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    last_matched_symbols: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class ResearchNote(Base):
    """Cross-cutting Research Notes & Trade Thesis with Snapshot PNGs (Chunk 7 §4.17)."""

    __tablename__ = "research_notes"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, default="", index=True)
    robot_magic: Mapped[int | None] = mapped_column(Integer, nullable=True, index=True)
    brief_date: Mapped[str] = mapped_column(String(32), nullable=False, default="", index=True)
    title: Mapped[str] = mapped_column(String(180), nullable=False, default="")
    body_markdown: Mapped[str] = mapped_column(Text, nullable=False, default="")
    tags_json: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    snapshot_data_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    timeframe: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    price_ref: Mapped[float | None] = mapped_column(Float, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow, index=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class ConsoleMacro(Base):
    """User-defined command console macros & aliases (Chunk 9 §5)."""

    __tablename__ = "console_macros"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    alias: Mapped[str] = mapped_column(String(48), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    commands_json: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    pinned: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class CalculatorPreset(Base):
    """Server-persisted per-user calculator presets (Post-Fix 3 §8.5)."""

    __tablename__ = "calculator_presets"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    calculator_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    params_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class EtfFlowHistory(Base):
    """Persisted daily US BTC/ETH Spot ETF flows from SoSoValue (retains history beyond 30-day API window)."""

    __tablename__ = "etf_flow_history"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    asset: Mapped[str] = mapped_column(String(16), nullable=False, index=True)  # BTC | ETH
    fund_ticker: Mapped[str] = mapped_column(String(24), nullable=False, default="TOTAL", index=True)  # TOTAL|IBIT|FBTC
    trade_date: Mapped[str] = mapped_column(String(16), nullable=False, index=True)  # YYYY-MM-DD
    net_inflow_usd: Mapped[float | None] = mapped_column(Float, nullable=True)  # None => T+1 pending, NEVER 0
    total_net_assets_usd: Mapped[float | None] = mapped_column(Float, nullable=True)
    volume_usd: Mapped[float | None] = mapped_column(Float, nullable=True)
    is_pending: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    source: Mapped[str] = mapped_column(String(32), nullable=False, default="sosovalue")
    observed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    fetched_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class RobotRejection(Base):
    """Additive journal of EA candidates rejected by E1 filters (ER, VWAP, ATR%, RSI, Session, Risk Limit)."""

    __tablename__ = "robot_rejections"
    __table_args__ = (
        UniqueConstraint(
            "account_id",
            "magic_number",
            "symbol",
            "timestamp_utc_ms",
            "side",
            name="uq_robot_rejection_identity",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(
        ForeignKey("trading_accounts.id", ondelete="CASCADE"), nullable=False, index=True
    )
    magic_number: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, index=True)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    timestamp_utc_ms: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    side: Mapped[str] = mapped_column(String(8), nullable=False, default="BUY")  # BUY | SELL
    entry_price: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    reason_mask: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    features_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    shadow_outcome_r: Mapped[float | None] = mapped_column(Float, nullable=True)
    shadow_mfe_r: Mapped[float | None] = mapped_column(Float, nullable=True)
    shadow_mae_r: Mapped[float | None] = mapped_column(Float, nullable=True)
    shadow_status: Mapped[str] = mapped_column(
        String(24), nullable=False, default="PENDING"
    )  # PENDING | EVALUATED_TICKS | AMBIGUOUS_OHLC | NO_DATA
    source: Mapped[str] = mapped_column(String(32), nullable=False, default="ep_ipc")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class MarketSelection(Base):
    """Versioned market selection linking Market Explorer table, treemap, breadth matrix, scatter, news & calendar."""

    __tablename__ = "market_selections"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False, default="Выборка рынка")
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    parent_id: Mapped[str | None] = mapped_column(String(36), nullable=True, index=True)
    filters_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    as_of: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    source: Mapped[str] = mapped_column(String(64), nullable=False, default="terminal_universe")
    coverage_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    snapshot_id: Mapped[str] = mapped_column(String(64), nullable=False, default="", index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


class UserWatchlist(Base):
    """User watchlists, theme baskets, and research workspaces linked to a selection_id with entered/exited history."""

    __tablename__ = "user_watchlists"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    workspace_kind: Mapped[str] = mapped_column(
        String(32), nullable=False, default="watchlist"
    )  # watchlist | theme_basket | workspace
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    selection_id: Mapped[str | None] = mapped_column(
        ForeignKey("market_selections.id", ondelete="SET NULL"), nullable=True, index=True
    )
    symbols_json: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    previous_symbols_json: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    notes_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    last_viewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


class CbarFxRate(Base):
    """Official daily FX rates from Central Bank of Azerbaijan (cbar.az XML) with currency nominal preserved."""

    __tablename__ = "cbar_fx_rates"
    __table_args__ = (UniqueConstraint("rate_date", "currency_code", name="uq_cbar_fx_date_ccy"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    rate_date: Mapped[str] = mapped_column(String(16), nullable=False, index=True)  # YYYY-MM-DD
    currency_code: Mapped[str] = mapped_column(String(12), nullable=False, index=True)  # USD, EUR, JPY, ...
    nominal: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    value_azn: Mapped[float] = mapped_column(Float, nullable=False)
    rate_per_unit_azn: Mapped[float] = mapped_column(Float, nullable=False)
    currency_name: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    source_url: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    fetched_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)


class SofazGoldSnapshot(Base):
    """Verified quarterly SOFAZ gold holdings snapshots (tonnes + % of portfolio + official PDF link)."""

    __tablename__ = "sofaz_gold_snapshots"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    quarter_key: Mapped[str] = mapped_column(String(16), unique=True, nullable=False, index=True)  # e.g. 2026-Q3
    report_date: Mapped[str] = mapped_column(String(16), nullable=False, index=True)  # YYYY-MM-DD
    published_date: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    gold_tonnes: Mapped[float] = mapped_column(Float, nullable=False)
    gold_share_pct: Mapped[float] = mapped_column(Float, nullable=False)
    total_assets_usd_bn: Mapped[float | None] = mapped_column(Float, nullable=True)
    gold_value_usd_bn: Mapped[float | None] = mapped_column(Float, nullable=True)
    source_pdf_url: Mapped[str] = mapped_column(Text, nullable=False, default="")
    notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    is_verified: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_by: Mapped[str] = mapped_column(String(64), nullable=False, default="official_seed")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=_utcnow, onupdate=_utcnow
    )


Index("ix_audit_logs_action_created", AuditLog.action, AuditLog.created_at)
Index("ix_market_bars_lookup", MarketBar.symbol, MarketBar.timeframe, MarketBar.bar_time)
Index("ix_dashboard_layouts_user_active", UserDashboardLayout.user_id, UserDashboardLayout.is_active)
Index("ix_ai_interactions_user_route", AiInteraction.user_id, AiInteraction.page_route, AiInteraction.created_at_utc)
Index("ix_desk_briefs_period", DeskBrief.period_type, DeskBrief.period_key, DeskBrief.env_mode)
Index("ix_research_notes_user_symbol", ResearchNote.user_id, ResearchNote.symbol, ResearchNote.created_at)
Index("ix_console_macros_user_alias", ConsoleMacro.user_id, ConsoleMacro.alias)
Index("ix_calculator_presets_user_calc", CalculatorPreset.user_id, CalculatorPreset.calculator_id)
Index(
    "ix_etf_flow_history_unique_row",
    EtfFlowHistory.asset,
    EtfFlowHistory.fund_ticker,
    EtfFlowHistory.trade_date,
    unique=True,
)
Index(
    "ix_robot_rejections_acct_magic_ts",
    RobotRejection.account_id,
    RobotRejection.magic_number,
    RobotRejection.timestamp_utc_ms,
)
Index("ix_robot_rejections_sym_ts", RobotRejection.symbol, RobotRejection.timestamp_utc_ms)
Index("ix_market_selections_user_created", MarketSelection.user_id, MarketSelection.created_at)
Index("ix_user_watchlists_user_updated", UserWatchlist.user_id, UserWatchlist.updated_at)
Index("ix_cbar_fx_rates_ccy_date", CbarFxRate.currency_code, CbarFxRate.rate_date)
