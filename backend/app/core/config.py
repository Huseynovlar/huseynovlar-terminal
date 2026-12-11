from __future__ import annotations

import contextlib
import json
import logging
import os
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, Field
from pydantic_settings import BaseSettings, SettingsConfigDict

_config_logger = logging.getLogger(__name__)


class DockerNodeConfig(BaseModel):
    """Validated configuration for a single local or remote Docker Engine / socket-proxy node."""

    id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=128)
    url: str = Field(min_length=1, max_length=512)
    is_remote: bool = False
    location: str | None = Field(default=None, max_length=128)


def default_local_docker_node(docker_host: str | None = None) -> DockerNodeConfig:
    """Return the default single local Docker node for backwards compatibility."""
    env_host = (docker_host if docker_host is not None else os.getenv("DOCKER_HOST", "")).strip()
    url = env_host.rstrip("/") if env_host else "unix:///var/run/docker.sock"
    return DockerNodeConfig(
        id="main",
        name="huseynovlar-main",
        url=url,
        is_remote=False,
        location="Nuremberg",
    )


def parse_docker_nodes(raw_json: str | None, *, docker_host: str | None = None) -> list[DockerNodeConfig]:
    """Parse DOCKER_NODES_JSON safely with full backwards compatibility."""
    raw = (raw_json or "").strip()
    if not raw:
        return [default_local_docker_node(docker_host=docker_host)]

    try:
        parsed = json.loads(raw)
    except Exception as exc:
        _config_logger.warning("Invalid DOCKER_NODES_JSON (%s); falling back to default local node", exc)
        return [default_local_docker_node(docker_host=docker_host)]

    if not isinstance(parsed, list):
        _config_logger.warning("DOCKER_NODES_JSON must be a JSON array; falling back to default local node")
        return [default_local_docker_node(docker_host=docker_host)]

    env_host = (docker_host if docker_host is not None else os.getenv("DOCKER_HOST", "")).strip()
    nodes: list[DockerNodeConfig] = []
    seen_ids: set[str] = set()
    for entry in parsed:
        if not isinstance(entry, dict):
            continue
        try:
            raw_url = str(entry.get("url") or "").strip()
            if raw_url == "local-socket":
                raw_url = env_host.rstrip("/") if env_host else "unix:///var/run/docker.sock"
            elif raw_url.startswith(("http://", "https://")):
                raw_url = raw_url.rstrip("/")
            elif raw_url.startswith("unix://"):
                pass
            else:
                _config_logger.warning("Skipping Docker node with unsupported URL scheme: %r", raw_url)
                continue

            node = DockerNodeConfig(
                id=str(entry.get("id") or "").strip(),
                name=str(entry.get("name") or "").strip(),
                url=raw_url,
                is_remote=bool(entry.get("is_remote", False)),
                location=(str(entry["location"]).strip() if entry.get("location") is not None else None) or None,
            )
            if node.id in seen_ids:
                continue
            seen_ids.add(node.id)
            nodes.append(node)
        except Exception as exc:
            _config_logger.warning("Skipping invalid DOCKER_NODES_JSON entry %r: %s", entry, exc)

    if not nodes:
        return [default_local_docker_node(docker_host=docker_host)]
    return nodes


def _resolve_default_config_dir() -> Path:
    env_dir = os.environ.get("CONFIG_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    container_dir = Path("/app/config")
    if container_dir.exists() and container_dir.is_dir():
        return container_dir
    return Path(__file__).resolve().parents[3] / "config"


def load_integrations_env(path: str | Path) -> dict[str, str]:
    """Parse a dotenv-style /opt/huseynovlar-terminal/.env file safely."""
    file_path = Path(path)
    if not file_path.is_file():
        return {}
    try:
        raw = file_path.read_text(encoding="utf-8")
    except OSError:
        return {}

    parsed: dict[str, str] = {}
    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("export "):
            stripped = stripped[7:].strip()
        if "=" not in stripped:
            continue
        key, value = stripped.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and ((value[0] == '"' and value[-1] == '"') or (value[0] == "'" and value[-1] == "'")):
            value = value[1:-1]
        if key:
            parsed[key] = value
    return parsed


def normalize_itick_urls(ws_url: str, rest_base: str) -> tuple[str, str]:
    """Normalize bare hostnames in ITICK_FX_WS_URL (e.g. `api-free.itick.org` or `api-free`).

    Returns `(normalized_ws_url, normalized_rest_base)`.
    """
    raw_ws = (ws_url or "").strip()
    raw_rest = (rest_base or "").strip()

    if not raw_ws:
        norm_ws = "wss://api-free.itick.org/forex"
    elif raw_ws.startswith(("wss://", "ws://")):
        stripped = raw_ws.rstrip("/")
        # If no path after host, append /forex
        scheme, rest = stripped.split("://", 1)
        norm_ws = f"{scheme}://{rest}/forex" if "/" not in rest else stripped
    elif raw_ws.startswith(("https://", "http://")):
        scheme, rest = raw_ws.rstrip("/").split("://", 1)
        ws_scheme = "wss" if scheme == "https" else "ws"
        norm_ws = f"{ws_scheme}://{rest}/forex" if "/" not in rest else f"{ws_scheme}://{rest}"
    else:
        # Bare hostname (e.g. `api-free.itick.org` or `api-free.itick.org/forex`)
        host_part = raw_ws.lstrip("/").rstrip("/")
        if "." not in host_part.split("/", 1)[0]:
            host_part = f"{host_part}.itick.org"
        norm_ws = f"wss://{host_part}/forex" if "/" not in host_part else f"wss://{host_part}"

    # Extract host from normalized WS URL for REST base fallback
    ws_host = norm_ws.split("://", 1)[1].split("/", 1)[0]
    if not raw_rest:
        norm_rest = f"https://{ws_host}"
    elif raw_rest.startswith(("https://", "http://")):
        norm_rest = raw_rest.rstrip("/")
    else:
        r_host = raw_rest.lstrip("/").rstrip("/")
        if "." not in r_host.split("/", 1)[0]:
            r_host = f"{r_host}.itick.org"
        norm_rest = f"https://{r_host}"

    return norm_ws, norm_rest


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    mt5_monitor_enabled: bool = Field(default=False, alias="MT5_MONITOR_ENABLED")
    mt5_monitor_assignment_key: str = Field(default="", alias="MT5_MONITOR_ASSIGNMENT_PUBLIC_KEY")
    mt5_monitor_native_assignment_key: str = Field(default="", alias="MT5_MONITOR_NATIVE_ASSIGNMENT_PUBLIC_KEY")
    mt5_monitor_native_server_modes: dict[str, Literal["DEMO", "REAL"]] = Field(
        default_factory=dict, alias="MT5_MONITOR_NATIVE_SERVER_MODES"
    )
    mt5_monitor_native_real_enabled: bool = Field(default=False, alias="MT5_MONITOR_NATIVE_REAL_ENABLED")
    mt5_monitor_native_financial_enabled: bool = Field(default=False, alias="MT5_MONITOR_NATIVE_FINANCIAL_ENABLED")
    mt5_monitor_native_wss_key: str = Field(default="", alias="MT5_MONITOR_NATIVE_WSS_PUBLIC_KEY")
    mt5_monitor_trusted_demo_enabled: bool = Field(default=False, alias="MT5_MONITOR_TRUSTED_DEMO_ENABLED")
    mt5_monitor_trusted_demo_key: str = Field(default="", alias="MT5_MONITOR_TRUSTED_DEMO_PUBLIC_KEY")
    mt5_monitor_trusted_real_enabled: bool = Field(default=False, alias="MT5_MONITOR_TRUSTED_REAL_ENABLED")
    mt5_monitor_trusted_real_key: str = Field(default="", alias="MT5_MONITOR_TRUSTED_REAL_PUBLIC_KEY")
    mt5_monitor_trusted_real_profile: dict = Field(default_factory=dict, alias="MT5_MONITOR_TRUSTED_REAL_PROFILE")
    mt5_monitor_trusted_demo_profiles: dict[str, dict] = Field(
        default_factory=dict, alias="MT5_MONITOR_TRUSTED_DEMO_PROFILES"
    )
    mt5_monitor_directory_tls_names: list[str] = Field(
        default_factory=list, alias="MT5_MONITOR_DIRECTORY_TLS_NAMES"
    )
    mt5_monitor_verifier_key: str = Field(default="", alias="MT5_MONITOR_VERIFIER_PUBLIC_KEY")
    mt5_monitor_profile_id: str = Field(default="", alias="MT5_MONITOR_EXNESS_PROFILE_ID")
    mt5_monitor_server_aliases: dict[str, str] = Field(default_factory=dict, alias="MT5_MONITOR_SERVER_ALIASES")
    mt5_monitor_companies: dict[str, str] = Field(default_factory=dict, alias="MONITOR_SERVER_COMPANIES")
    mt5_monitor_profile_by_server: dict[str, str] = Field(default_factory=dict, alias="MT5_MONITOR_PROFILE_BY_SERVER")
    mt5_monitor_servers: str = Field(default="", alias="MT5_MONITOR_SERVERS")
    mt5_monitor_kek_file: str = Field(default="", alias="MT5_MONITOR_KEK_FILE")
    mt5_monitor_key_id: str = Field(default="", alias="MT5_MONITOR_KEY_ID")
    mt5_monitor_installation: str = Field(default="", alias="MT5_MONITOR_INSTALLATION")

    balance_ledger_reads: bool = Field(default=False, alias="BALANCE_LEDGER_READS")
    balance_ledger_accounts: str = Field(default="", alias="BALANCE_LEDGER_ACCOUNTS")
    balance_ledger_enabled: bool = Field(default=False, alias="BALANCE_LEDGER_ENABLED")

    app_name: str = "Huseynovlar Terminal"
    app_version: str = "2.1.7"
    environment: str = Field(default="production", alias="ENVIRONMENT")

    terminal_domain: str = Field(default="terminal.huseynovlar.org", alias="TERMINAL_DOMAIN")
    terminal_origin: str = Field(default="https://terminal.huseynovlar.org", alias="TERMINAL_ORIGIN")
    webauthn_rp_id: str = Field(default="terminal.huseynovlar.org", alias="WEBAUTHN_RP_ID")
    webauthn_rp_name: str = Field(default="Huseynovlar Terminal", alias="WEBAUTHN_RP_NAME")
    default_timezone: str = Field(default="UTC", alias="DEFAULT_TIMEZONE")

    database_url: str = Field(
        default="postgresql+asyncpg://terminal_app:changeme@postgres:5432/huseynovlar_terminal",
        alias="DATABASE_URL",
    )
    db_pool_size: int = Field(default=5, alias="DB_POOL_SIZE")
    db_max_overflow: int = Field(default=5, alias="DB_MAX_OVERFLOW")
    db_pool_timeout: int = Field(default=10, alias="DB_POOL_TIMEOUT")
    db_pool_recycle: int = Field(default=1800, alias="DB_POOL_RECYCLE")
    db_pool_pre_ping: bool = Field(default=True, alias="DB_POOL_PRE_PING")
    redis_url: str = Field(default="redis://redis:6379/0", alias="REDIS_URL")

    jwt_secret_key: str = Field(default="dev-only-change-me-in-production-32bytes", alias="JWT_SECRET_KEY")
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = Field(default=120, alias="ACCESS_TOKEN_EXPIRE_MINUTES")
    refresh_token_expire_days: int = Field(default=14, alias="REFRESH_TOKEN_EXPIRE_DAYS")
    cookie_secure: bool = Field(default=True, alias="COOKIE_SECURE")

    vault_master_key: str = Field(default="dev-only-vault-master-key-change-me", alias="VAULT_MASTER_KEY")

    config_dir: Path = Field(default_factory=_resolve_default_config_dir, alias="CONFIG_DIR")

    managed_container_label: str = Field(default="exness-panel.managed=true", alias="MANAGED_CONTAINER_LABEL")
    allowed_mt5_containers: str = Field(default="", alias="ALLOWED_MT5_CONTAINERS")
    docker_nodes_json: str = Field(default="", alias="DOCKER_NODES_JSON")

    # External integrations (loaded from /etc/huseynovlar/config.env or fallback /opt/huseynovlar-terminal/.env)
    integrations_env_path: str = Field(
        default="/etc/huseynovlar/config.env",
        alias="INTEGRATIONS_ENV_PATH",
    )
    google_ai_api_key: str = Field(default="", alias="GOOGLE_AI_API_KEY")
    google_ai_default_model: str = Field(default="gemini-2.5-flash", alias="GOOGLE_AI_DEFAULT_MODEL")
    alerts_bot_webhook_url: str = Field(
        default="http://huseynovlar-core:8080/internal/webhooks/trading",
        alias="ALERTS_BOT_WEBHOOK_URL",
    )
    alerts_bot_webhook_secret: str = Field(default="", alias="ALERTS_BOT_WEBHOOK_SECRET")
    ip_geo_api_url: str = Field(default="https://ipwho.is/{ip}", alias="IP_GEO_API_URL")

    # Market-data WebSocket & REST providers (loaded from /etc/huseynovlar/config.env)
    alpaca_endpoint: str = Field(default="https://paper-api.alpaca.markets/v2", alias="ALPACA_ENDPOINT")
    alpaca_iex_ws_url: str = Field(default="wss://stream.data.alpaca.markets/v2/iex", alias="ALPACA_IEX_WS_URL")
    alpaca_api_key: str = Field(default="", alias="ALPACA_API_KEY")
    alpaca_api_secret: str = Field(default="", alias="ALPACA_API_SECRET")
    itick_api_key: str = Field(default="", alias="ITICK_API_KEY")
    itick_rest_base: str = Field(default="https://api-free.itick.org", alias="ITICK_REST_BASE")
    itick_fx_ws_url: str = Field(default="wss://api-free.itick.org/forex", alias="ITICK_FX_WS_URL")
    tiingo_api_key: str = Field(default="", alias="TIINGO_API_KEY")
    tiingo_fx_ws_url: str = Field(default="wss://api.tiingo.com/fx", alias="TIINGO_FX_WS_URL")
    # Capital.com Public API (REST + WSS). Empty credentials => adapter skipped with status "unconfigured".
    capitalcom_api_key: str = Field(default="", alias="CAPITALCOM_API_KEY")
    capitalcom_identifier: str = Field(default="", alias="CAPITALCOM_IDENTIFIER")
    capitalcom_api_password: str = Field(default="", alias="CAPITALCOM_API_PASSWORD")
    capitalcom_env: str = Field(default="demo", alias="CAPITALCOM_ENV")
    siftingio_api_key: str = Field(default="", alias="SIFTINGIO_API_KEY")
    siftingio_ws_url: str = Field(default="wss://ws.sifting.io/v1/stream", alias="SIFTINGIO_WS_URL")
    okx_public_ws_url: str = Field(default="wss://ws.okx.com/ws/v5/public", alias="OKX_PUBLIC_WS_URL")
    finnhub_api_key: str = Field(default="", alias="FINNHUB_API_KEY")
    twelvedata_api_key: str = Field(default="", alias="TWELVEDATA_API_KEY")
    kraken_api_key: str = Field(default="", alias="KRAKEN_API_KEY")
    kraken_private_key: str = Field(default="", alias="KRAKEN_PRIVATE_KEY")
    exness_account_id: str = Field(default="", alias="EXNESS_ACCOUNT_ID")

    # Read-Only MT5 Market Data Feeder over WebSocket (/ws/mt5-feed)
    mt5_feeder_enabled: bool = Field(default=False, alias="MT5_FEEDER_ENABLED")
    mt5_feeder_api_key: str = Field(default="", alias="MT5_FEEDER_API_KEY")
    mt5_feeder_strip_suffixes: str = Field(default="m,c", alias="MT5_FEEDER_STRIP_SUFFIXES")
    mt5_feeder_stale_sec: int = Field(default=15, alias="MT5_FEEDER_STALE_SEC")

    # Market Data Engine V2 feature flags (MUST default to False for 100% prod backwards compatibility)
    market_data_v2_enabled: bool = Field(default=False, alias="MARKET_DATA_V2_ENABLED")
    market_replay_enabled: bool = Field(default=False, alias="MARKET_REPLAY_ENABLED")
    market_provider_storage_v2: bool = Field(default=False, alias="MARKET_PROVIDER_STORAGE_V2")

    # Bounded flow-control & replay retention knobs (Master Spec Section 7)
    market_max_frame_bytes: int = Field(default=4 * 1024 * 1024, alias="MARKET_MAX_FRAME_BYTES")
    market_ws_client_queue_max_items: int = Field(default=1024, alias="MARKET_WS_CLIENT_QUEUE_MAX_ITEMS")
    market_ws_client_queue_max_bytes: int = Field(
        default=4 * 1024 * 1024, alias="MARKET_WS_CLIENT_QUEUE_MAX_BYTES"
    )
    market_replay_stream_maxlen: int = Field(default=5000, alias="MARKET_REPLAY_STREAM_MAXLEN")
    market_replay_retention_sec: int = Field(default=1800, alias="MARKET_REPLAY_RETENTION_SEC")

    # Institutional, Macro, Calendar & BMAP providers (loaded from /etc/huseynovlar/config.env)
    fred_api_key: str = Field(default="", alias="FRED_API_KEY")
    eia_api_key: str = Field(default="", alias="EIA_API_KEY")
    nasa_firms_map_key: str = Field(default="", alias="NASA_FIRMS_MAP_KEY")
    nasa_firms_api_key: str = Field(default="", alias="NASA_FIRMS_API_KEY")
    bls_api_key: str = Field(default="", alias="BLS_API_KEY")
    usda_api_key: str = Field(default="", alias="USDA_API_KEY")
    gie_api_key: str = Field(default="", alias="GIE_API_KEY")
    lda_api_key: str = Field(default="", alias="LDA_API_KEY")
    openfda_api_key: str = Field(default="", alias="OPENFDA_API_KEY")
    sec_user_agent: str = Field(
        default="HuseynovlarTerminal/2.1 (research@huseynovlar.com)",
        alias="SEC_USER_AGENT",
    )
    coinmarketcal_api_key: str = Field(default="", alias="COINMARKETCAL_API_KEY")
    openwaters_api_key: str = Field(default="", alias="OPENWATERS_API_KEY")
    digitraffic_user: str = Field(
        default="HuseynovlarTerminal/2.2 (research@huseynovlar.com)",
        alias="DIGITRAFFIC_USER",
    )

    # Free Data Feeds v2.2 optional adapters (gracefully skipped when unset)
    marketaux_api_key: str = Field(default="", alias="MARKETAUX_API_KEY")
    alpha_vantage_api_key: str = Field(default="", alias="ALPHA_VANTAGE_API_KEY")
    bea_api_key: str = Field(default="", alias="BEA_API_KEY")
    sosovalue_api_key: str = Field(default="", alias="SOSOVALUE_API_KEY")
    coingecko_demo_api_key: str = Field(default="", alias="COINGECKO_DEMO_API_KEY")
    etherscan_api_key: str = Field(default="", alias="ETHERSCAN_API_KEY")
    jodi_email: str = Field(default="", alias="JODI_EMAIL")
    jodi_password: str = Field(default="", alias="JODI_PASSWORD")
    acled_email: str = Field(default="", alias="ACLED_EMAIL")
    acled_password: str = Field(default="", alias="ACLED_PASSWORD")
    copernicus_client_id: str = Field(default="", alias="COPERNICUS_CLIENT_ID")
    copernicus_client_secret: str = Field(default="", alias="COPERNICUS_CLIENT_SECRET")
    barentswatch_client_id: str = Field(default="", alias="BARENTSWATCH_CLIENT_ID")
    barentswatch_client_secret: str = Field(default="", alias="BARENTSWATCH_CLIENT_SECRET")

    # Options & Volatility providers (v2.2.0, gracefully skipped when unset)
    oanor_api_key: str = Field(default="", alias="OANOR_API_KEY")
    alpaca_options_ws_url: str = Field(
        default="wss://stream.data.alpaca.markets/v1beta1/indicative",
        alias="ALPACA_OPTIONS_WS_URL",
    )
    tradytics_api_key: str = Field(default="", alias="TRADYTICS_API_KEY")
    deribit_client_id: str = Field(default="", alias="DERIBIT_CLIENT_ID")
    deribit_client_secret: str = Field(default="", alias="DERIBIT_CLIENT_SECRET")
    enable_dukascopy_default: bool = Field(default=False, alias="ENABLE_DUKASCOPY_DEFAULT")

    # FreeLLMAPI internal gateway (huseynovlar_webhooks network) + OpenAI-compatible fallback
    freellmapi_url: str = Field(default="http://freellmapi:3001/v1", alias="FREELLMAPI_URL")
    freellmapi_api_key: str = Field(default="", alias="FREELLMAPI_API_KEY")
    freellmapi_model: str = Field(default="auto", alias="FREELLMAPI_MODEL")
    llm_api_key: str = Field(default="", alias="LLM_API_KEY")
    llm_base_url: str = Field(default="", alias="LLM_BASE_URL")
    llm_model: str = Field(default="", alias="LLM_MODEL")

    # Nightly encrypted backup settings (Section 8)
    backup_dir: str = Field(default="/var/backups/huseynovlar", alias="BACKUP_DIR")
    backup_age_recipient: str = Field(default="", alias="BACKUP_AGE_RECIPIENT")
    backup_s3_endpoint: str = Field(default="", alias="BACKUP_S3_ENDPOINT")
    backup_s3_bucket: str = Field(default="", alias="BACKUP_S3_BUCKET")

    # Desktop app signature & direct release hosting (Chunk 6 Sections 2–3)
    require_desktop_app_signature: bool = Field(default=False, alias="REQUIRE_DESKTOP_APP_SIGNATURE")
    desktop_app_signature_secret: str = Field(
        default="huseynovlar-terminal-tauri-v2-desktop-client",
        alias="DESKTOP_APP_SIGNATURE_SECRET",
    )
    desktop_releases_dir: str = Field(
        default="/var/lib/huseynovlar/downloads",
        alias="DESKTOP_RELEASES_DIR",
    )

    def model_post_init(self, __context: Any) -> None:
        # Support alternative env names if primary aliases are empty
        if not self.google_ai_api_key:
            self.google_ai_api_key = os.getenv("GEMINI_API_KEY", "").strip()
        if self.google_ai_default_model == "gemini-2.5-flash":
            alt_model = os.getenv("GEMINI_DEFAULT_MODEL", "").strip()
            if alt_model:
                self.google_ai_default_model = alt_model
        if os.getenv("TELEGRAM_WEBHOOK_URL", "").strip():
            self.alerts_bot_webhook_url = os.getenv("TELEGRAM_WEBHOOK_URL", "").strip()
        elif (
            self.environment == "test"
            and "alerts_bot_webhook_url" not in self.model_fields_set
            and not os.getenv("ALERTS_BOT_WEBHOOK_URL", "").strip()
            and self.alerts_bot_webhook_url == "http://huseynovlar-core:8080/internal/webhooks/trading"
        ):
            self.alerts_bot_webhook_url = ""
        if not self.alerts_bot_webhook_secret:
            self.alerts_bot_webhook_secret = os.getenv("TELEGRAM_WEBHOOK_SECRET", "").strip()

        # Populate/override from /etc/huseynovlar/config.env (or legacy /opt/huseynovlar-terminal/.env)
        etc_values = load_integrations_env(self.integrations_env_path)
        if not etc_values and self.integrations_env_path == "/etc/huseynovlar/config.env":
            etc_values = load_integrations_env("/opt/huseynovlar-terminal/.env")
        if etc_values:
            gemini_key = etc_values.get("GEMINI_API_KEY") or etc_values.get("GOOGLE_AI_API_KEY")
            if gemini_key:
                self.google_ai_api_key = gemini_key.strip()

            gemini_model = etc_values.get("GEMINI_DEFAULT_MODEL") or etc_values.get("GOOGLE_AI_DEFAULT_MODEL")
            if gemini_model:
                self.google_ai_default_model = gemini_model.strip()

            webhook_url = etc_values.get("TELEGRAM_WEBHOOK_URL") or etc_values.get("ALERTS_BOT_WEBHOOK_URL")
            if webhook_url:
                self.alerts_bot_webhook_url = webhook_url.strip()

            webhook_secret = etc_values.get("TELEGRAM_WEBHOOK_SECRET") or etc_values.get("ALERTS_BOT_WEBHOOK_SECRET")
            if webhook_secret:
                self.alerts_bot_webhook_secret = webhook_secret.strip()

            ip_geo = etc_values.get("IP_GEO_API_URL")
            if ip_geo:
                self.ip_geo_api_url = ip_geo.strip()

            for env_key, attr_name in (
                ("ALPACA_ENDPOINT", "alpaca_endpoint"),
                ("ALPACA_IEX_WS_URL", "alpaca_iex_ws_url"),
                ("ALPACA_API_KEY", "alpaca_api_key"),
                ("ALPACA_API_SECRET", "alpaca_api_secret"),
                ("ITICK_API_KEY", "itick_api_key"),
                ("ITICK_REST_BASE", "itick_rest_base"),
                ("ITICK_FX_WS_URL", "itick_fx_ws_url"),
                ("TIINGO_API_KEY", "tiingo_api_key"),
                ("TIINGO_FX_WS_URL", "tiingo_fx_ws_url"),
                ("CAPITALCOM_API_KEY", "capitalcom_api_key"),
                ("CAPITALCOM_IDENTIFIER", "capitalcom_identifier"),
                ("CAPITALCOM_API_PASSWORD", "capitalcom_api_password"),
                ("CAPITALCOM_ENV", "capitalcom_env"),
                ("SIFTINGIO_API_KEY", "siftingio_api_key"),
                ("SIFTINGIO_WS_URL", "siftingio_ws_url"),
                ("OKX_PUBLIC_WS_URL", "okx_public_ws_url"),
                ("FINNHUB_API_KEY", "finnhub_api_key"),
                ("TWELVEDATA_API_KEY", "twelvedata_api_key"),
                ("KRAKEN_API_KEY", "kraken_api_key"),
                ("KRAKEN_PRIVATE_KEY", "kraken_private_key"),
                ("EXNESS_ACCOUNT_ID", "exness_account_id"),
                ("MT5_FEEDER_API_KEY", "mt5_feeder_api_key"),
                ("MT5_FEEDER_STRIP_SUFFIXES", "mt5_feeder_strip_suffixes"),
                ("FRED_API_KEY", "fred_api_key"),
                ("EIA_API_KEY", "eia_api_key"),
                ("NASA_FIRMS_MAP_KEY", "nasa_firms_map_key"),
                ("NASA_FIRMS_API_KEY", "nasa_firms_api_key"),
                ("BLS_API_KEY", "bls_api_key"),
                ("USDA_API_KEY", "usda_api_key"),
                ("GIE_API_KEY", "gie_api_key"),
                ("LDA_API_KEY", "lda_api_key"),
                ("OPENFDA_API_KEY", "openfda_api_key"),
                ("SEC_USER_AGENT", "sec_user_agent"),
                ("COINMARKETCAL_API_KEY", "coinmarketcal_api_key"),
                ("OPENWATERS_API_KEY", "openwaters_api_key"),
                ("DIGITRAFFIC_USER", "digitraffic_user"),
                ("MARKETAUX_API_KEY", "marketaux_api_key"),
                ("ALPHA_VANTAGE_API_KEY", "alpha_vantage_api_key"),
                ("BEA_API_KEY", "bea_api_key"),
                ("SOSOVALUE_API_KEY", "sosovalue_api_key"),
                ("COINGECKO_DEMO_API_KEY", "coingecko_demo_api_key"),
                ("ETHERSCAN_API_KEY", "etherscan_api_key"),
                ("JODI_EMAIL", "jodi_email"),
                ("JODI_PASSWORD", "jodi_password"),
                ("ACLED_EMAIL", "acled_email"),
                ("ACLED_PASSWORD", "acled_password"),
                ("COPERNICUS_CLIENT_ID", "copernicus_client_id"),
                ("COPERNICUS_CLIENT_SECRET", "copernicus_client_secret"),
                ("BARENTSWATCH_CLIENT_ID", "barentswatch_client_id"),
                ("BARENTSWATCH_CLIENT_SECRET", "barentswatch_client_secret"),
                ("OANOR_API_KEY", "oanor_api_key"),
                ("ALPACA_OPTIONS_WS_URL", "alpaca_options_ws_url"),
                ("TRADYTICS_API_KEY", "tradytics_api_key"),
                ("DERIBIT_CLIENT_ID", "deribit_client_id"),
                ("DERIBIT_CLIENT_SECRET", "deribit_client_secret"),
                ("FREELLMAPI_URL", "freellmapi_url"),
                ("FREELLMAPI_API_KEY", "freellmapi_api_key"),
                ("FREELLMAPI_MODEL", "freellmapi_model"),
                ("LLM_API_KEY", "llm_api_key"),
                ("LLM_BASE_URL", "llm_base_url"),
                ("LLM_MODEL", "llm_model"),
                ("BACKUP_DIR", "backup_dir"),
                ("BACKUP_AGE_RECIPIENT", "backup_age_recipient"),
                ("BACKUP_S3_ENDPOINT", "backup_s3_endpoint"),
                ("BACKUP_S3_BUCKET", "backup_s3_bucket"),
                ("DESKTOP_APP_SIGNATURE_SECRET", "desktop_app_signature_secret"),
                ("DESKTOP_RELEASES_DIR", "desktop_releases_dir"),
                ("DOCKER_NODES_JSON", "docker_nodes_json"),
            ):
                val = etc_values.get(env_key)
                if val:
                    setattr(self, attr_name, val.strip())

            # Normalize NASA FIRMS key alias
            if not self.nasa_firms_map_key and self.nasa_firms_api_key:
                self.nasa_firms_map_key = self.nasa_firms_api_key
            elif not self.nasa_firms_api_key and self.nasa_firms_map_key:
                self.nasa_firms_api_key = self.nasa_firms_map_key

            req_sig = etc_values.get("REQUIRE_DESKTOP_APP_SIGNATURE")
            if req_sig is not None:
                self.require_desktop_app_signature = req_sig.strip().lower() in ("1", "true", "yes", "on")

            en_duka = etc_values.get("ENABLE_DUKASCOPY_DEFAULT")
            if en_duka is not None:
                self.enable_dukascopy_default = en_duka.strip().lower() in ("1", "true", "yes", "on")

            en_mt5 = etc_values.get("MT5_FEEDER_ENABLED")
            if en_mt5 is not None:
                self.mt5_feeder_enabled = en_mt5.strip().lower() in ("1", "true", "yes", "on")

            stale_mt5 = etc_values.get("MT5_FEEDER_STALE_SEC")
            if stale_mt5 is not None:
                with contextlib.suppress(ValueError):
                    self.mt5_feeder_stale_sec = max(3, int(stale_mt5.strip()))

            for env_flag, attr_flag in (
                ("MARKET_DATA_V2_ENABLED", "market_data_v2_enabled"),
                ("MARKET_REPLAY_ENABLED", "market_replay_enabled"),
                ("MARKET_PROVIDER_STORAGE_V2", "market_provider_storage_v2"),
            ):
                raw_flag = etc_values.get(env_flag)
                if raw_flag is not None:
                    setattr(self, attr_flag, raw_flag.strip().lower() in ("1", "true", "yes", "on"))

        # Normalize bare hostnames in ITICK_FX_WS_URL (e.g. `api-free.itick.org` -> `wss://.../forex` + `https://...`)
        self.itick_fx_ws_url, self.itick_rest_base = normalize_itick_urls(
            self.itick_fx_ws_url,
            self.itick_rest_base,
        )

    def validate_production_secrets(self) -> None:
        """Fail fast on startup if production is missing real cryptographic secrets."""
        if (self.environment or "").strip().lower() != "production":
            return
        insecure_markers = ("dev-only", "changeme", "change-me", "placeholder")
        for env_name, value in (
            ("JWT_SECRET_KEY", self.jwt_secret_key),
            ("VAULT_MASTER_KEY", self.vault_master_key),
        ):
            clean = (value or "").strip()
            low = clean.lower()
            if len(clean) < 32 or any(marker in low for marker in insecure_markers):
                raise RuntimeError(
                    f"SECURITY REFUSAL: {env_name} is missing, too short (<32 chars), "
                    "or still uses a dev default in ENVIRONMENT=production."
                )

    def get_docker_nodes(self) -> list[DockerNodeConfig]:
        """Return validated Docker node list (or single local default node)."""
        raw = self.docker_nodes_json or os.getenv("DOCKER_NODES_JSON", "")
        return parse_docker_nodes(raw)

    def load_yaml_config(self, filename: str) -> dict[str, Any]:
        candidates = [
            self.config_dir / filename,
            Path("/app/config") / filename,
            Path(__file__).resolve().parents[3] / "config" / filename,
        ]
        path: Path | None = None
        mtime = 0.0
        for candidate in candidates:
            try:
                mtime = candidate.stat().st_mtime
                path = candidate
                break
            except OSError:
                continue
        if path is None:
            return {}
        cache_key = str(path)
        cached = _YAML_CONFIG_CACHE.get(cache_key)
        if cached is not None and cached[0] == mtime:
            return cached[1]
        with path.open("r", encoding="utf-8") as fh:
            data = yaml.safe_load(fh)
        parsed = data if isinstance(data, dict) else {}
        _YAML_CONFIG_CACHE[cache_key] = (mtime, parsed)
        return parsed


_YAML_CONFIG_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


@lru_cache
def get_settings() -> Settings:
    return Settings()
