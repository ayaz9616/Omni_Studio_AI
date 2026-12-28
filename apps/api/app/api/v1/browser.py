from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.db.models import User
from app.db.session import get_db
from app.services.browser_agent import (
    check_playwright_status,
    get_browser_run,
    list_browser_runs,
    run_browser_agent,
)

router = APIRouter(prefix="/browser", tags=["browser"])


class BrowserRunRequest(BaseModel):
    url: str
    goal: str = Field(..., min_length=2)
    model_id: str | None = None
    max_steps: int = Field(default=8, ge=1, le=15)


@router.get("/status")
async def browser_status(
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return check_playwright_status()


@router.post("/run")
async def browser_run(
    body: BrowserRunRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await run_browser_agent(
            db=db,
            user_id=current_user.id,
            url=body.url,
            goal=body.goal,
            model_id=body.model_id,
            max_steps=body.max_steps,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.get("/runs")
async def browser_runs(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[dict[str, Any]]:
    return await list_browser_runs(db, current_user.id)


@router.get("/runs/{run_id}")
async def browser_run_detail(
    run_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    run = await get_browser_run(db, current_user.id, run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Browser run not found.")
    return run
