from __future__ import annotations

from collections.abc import AsyncGenerator

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.config import Settings, get_settings
from app.core.database import Base, get_db
from app.core.http_pool import close_shared_http_client
from app.main import create_app


@pytest.fixture(autouse=True)
async def _close_test_http_pool():
    """ASGITransport does not run application lifespan; close before pytest closes its loop."""
    yield
    await close_shared_http_client()


@pytest.fixture
def test_settings() -> Settings:
    return Settings(
        ENVIRONMENT="test",
        TERMINAL_DOMAIN="terminal.huseynovlar.org",
        TERMINAL_ORIGIN="https://terminal.huseynovlar.org",
        WEBAUTHN_RP_ID="terminal.huseynovlar.org",
        JWT_SECRET_KEY="test-jwt-secret-key-at-least-32-bytes-long",
        VAULT_MASTER_KEY="test-vault-master-key-at-least-32-bytes",
        COOKIE_SECURE=False,
    )


@pytest.fixture
async def client(test_settings: Settings) -> AsyncGenerator[AsyncClient, None]:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    import app.core.database as db_mod

    prev_factory = db_mod._session_factory
    db_mod._session_factory = session_factory

    app = create_app()

    async def override_get_db() -> AsyncGenerator[AsyncSession, None]:
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_settings] = lambda: test_settings

    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as ac:
            yield ac
    finally:
        db_mod._session_factory = prev_factory
        await engine.dispose()
