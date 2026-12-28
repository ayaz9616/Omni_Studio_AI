from __future__ import annotations

import logging
from pathlib import Path
from typing import AsyncIterator

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine

from app.core.config import get_settings
from app.db.base import Base

logger = logging.getLogger(__name__)

_engine: AsyncEngine | None = None
_session_factory: async_sessionmaker[AsyncSession] | None = None
_db_capabilities: dict[str, bool | str] = {
    "dialect": "sqlite",
    "pgvector": False,
    "fts_postgres": False,
}


def get_db_capabilities() -> dict[str, bool | str]:
    return dict(_db_capabilities)


def get_engine() -> AsyncEngine:
    global _engine, _session_factory
    if _engine is None:
        settings = get_settings()
        url = settings.database_url
        if url.startswith("sqlite"):
            # Ensure parent directory exists for SQLite file
            path_part = url.split("///", 1)[-1]
            if path_part and path_part != ":memory:":
                Path(path_part).parent.mkdir(parents=True, exist_ok=True)
            _engine = create_async_engine(
                url,
                echo=False,
                future=True,
                connect_args={"check_same_thread": False},
            )
            _db_capabilities["dialect"] = "sqlite"
        else:
            _engine = create_async_engine(
                url,
                echo=False,
                future=True,
                pool_size=10,
                max_overflow=20,
                pool_pre_ping=True,
            )
            _db_capabilities["dialect"] = "postgresql"
        _session_factory = async_sessionmaker(
            bind=_engine,
            class_=AsyncSession,
            expire_on_commit=False,
            autoflush=False,
        )
    return _engine


def get_session_factory() -> async_sessionmaker[AsyncSession]:
    if _session_factory is None:
        get_engine()
    assert _session_factory is not None
    return _session_factory


async def init_db() -> None:
    """Create tables and detect optional PostgreSQL extensions (pgvector, FTS)."""
    from app.db import models  # noqa: F401  Ensure metadata is populated

    engine = get_engine()
    async with engine.begin() as conn:
        if engine.dialect.name == "postgresql":
            _db_capabilities["dialect"] = "postgresql"
            _db_capabilities["fts_postgres"] = True
            try:
                await conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
                _db_capabilities["pgvector"] = True
                logger.info("PostgreSQL pgvector extension enabled.")
            except Exception as exc:
                _db_capabilities["pgvector"] = False
                logger.info(
                    "pgvector extension not available on this PostgreSQL server (%s); "
                    "using JSON embeddings + NumPy cosine similarity + tsvector FTS.",
                    exc,
                )
        else:
            _db_capabilities["dialect"] = engine.dialect.name
            _db_capabilities["pgvector"] = False
            _db_capabilities["fts_postgres"] = False
            if engine.dialect.name == "sqlite":
                await conn.execute(text("PRAGMA journal_mode=WAL"))
                await conn.execute(text("PRAGMA foreign_keys=ON"))
        await conn.run_sync(Base.metadata.create_all)


async def get_db() -> AsyncIterator[AsyncSession]:
    factory = get_session_factory()
    async with factory() as session:
        try:
            yield session
        finally:
            await session.close()


async def close_db() -> None:
    global _engine, _session_factory
    if _engine is not None:
        await _engine.dispose()
        _engine = None
        _session_factory = None
