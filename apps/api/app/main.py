from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.api.v1 import (
    approvals,
    artifacts,
    assistants,
    auth,
    browser,
    chat,
    connectors,
    conversations,
    files,
    jobs,
    mcp,
    media,
    memory,
    models,
    projects,
    research,
    sandbox,
    scheduler,
    shares,
    swarm,
    voice,
)
from app.core.config import get_settings
from app.db.session import close_db, get_db_capabilities, get_session_factory, init_db
from app.providers.registry import ensure_system_providers
from app.services.scheduler import start_scheduler, stop_scheduler

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger("omnistudio")

API_PREFIX = "/api/v1"
APP_VERSION = "1.0.0"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings = get_settings()
    settings.ensure_dirs()
    await init_db()
    logger.info("Database ready: %s", get_db_capabilities())

    # Register system providers (FreeLLMAPI + agy-byom) non-blockingly
    try:
        async with get_session_factory()() as db:
            await ensure_system_providers(db)
            await db.commit()
    except Exception as exc:
        logger.warning("Could not pre-register system providers: %s", exc)

    try:
        await start_scheduler()
    except Exception as exc:
        logger.warning("Scheduler startup warning: %s", exc)

    yield

    try:
        await stop_scheduler()
    except Exception as exc:
        logger.warning("Scheduler shutdown warning: %s", exc)
    await close_db()


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title=settings.app_name,
        version=APP_VERSION,
        docs_url="/docs",
        redoc_url="/redoc",
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Content-Disposition", "Content-Range", "Accept-Ranges"],
    )

    @app.get("/health")
    @app.get(f"{API_PREFIX}/health")
    async def health() -> dict:
        return {
            "status": "ok",
            "app": settings.app_name,
            "version": APP_VERSION,
            "db": get_db_capabilities(),
            "freellmapi_url": settings.freellmapi_base_url,
            "agy_byom_enabled": settings.agy_byom_enabled,
        }

    # Mount all v1 routers
    for module in (
        auth,
        models,
        conversations,
        projects,
        assistants,
        shares,
        artifacts,
        memory,
        approvals,
        jobs,
        chat,
        swarm,
        research,
        scheduler,
        files,
        media,
        voice,
        mcp,
        connectors,
        sandbox,
        browser,
    ):
        app.include_router(module.router, prefix=API_PREFIX)

    # Optional bundled web SPA fallback (useful for single-process production runs)
    web_dist = Path(__file__).resolve().parents[2] / "web" / "dist"
    if web_dist.is_dir() and (web_dist / "index.html").is_file():
        assets_dir = web_dist / "assets"
        if assets_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

        @app.get("/{full_path:path}", include_in_schema=False)
        async def serve_spa(full_path: str):
            if full_path.startswith("api/") or full_path in ("docs", "redoc", "openapi.json", "health"):
                raise HTTPException(status_code=404, detail="Not found")
            candidate = (web_dist / full_path).resolve()
            try:
                candidate.relative_to(web_dist.resolve())
                if candidate.is_file():
                    return FileResponse(str(candidate))
            except ValueError:
                pass
            return FileResponse(str(web_dist / "index.html"))

    return app


app = create_app()
