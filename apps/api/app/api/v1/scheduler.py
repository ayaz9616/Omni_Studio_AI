from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import get_settings
from app.db.models import ScheduledTask, User
from app.db.session import get_db
from app.services.scheduler.service import (
    get_next_run_iso,
    remove_task_job,
    run_task_now,
    sync_task_job,
    validate_cron_expression,
)

router = APIRouter(prefix="/scheduler", tags=["scheduler"])

_ALLOWED_MODES = {"chat", "research", "swarm"}


class CreateTaskRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=180)
    prompt: str = Field(..., min_length=1)
    cron_expression: str = Field(..., min_length=5, max_length=80)
    model_id: Optional[str] = None
    mode: str = Field(default="chat")
    is_enabled: bool = True


class UpdateTaskRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=180)
    prompt: Optional[str] = Field(default=None, min_length=1)
    cron_expression: Optional[str] = Field(default=None, min_length=5, max_length=80)
    model_id: Optional[str] = None
    mode: Optional[str] = None
    is_enabled: Optional[bool] = None


def _serialize_task(task: ScheduledTask) -> dict[str, Any]:
    return {
        "id": task.id,
        "user_id": task.user_id,
        "name": task.name,
        "prompt": task.prompt,
        "cron_expression": task.cron_expression,
        "model_id": task.model_id,
        "mode": task.mode,
        "is_enabled": task.is_enabled,
        "last_run_at": task.last_run_at.isoformat() if task.last_run_at else None,
        "last_result": task.last_result or "",
        "last_status": task.last_status or "never",
        "run_history": task.run_history or [],
        "next_run_at": get_next_run_iso(task.id),
        "created_at": task.created_at.isoformat() if task.created_at else None,
    }


@router.get("/tasks")
async def list_tasks(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    stmt = (
        select(ScheduledTask)
        .where(ScheduledTask.user_id == current_user.id)
        .order_by(ScheduledTask.created_at.desc())
    )
    tasks = list((await db.execute(stmt)).scalars().all())
    return [_serialize_task(t) for t in tasks]


@router.post("/tasks", status_code=status.HTTP_201_CREATED)
async def create_task(
    body: CreateTaskRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    mode = (body.mode or "chat").strip().lower()
    if mode not in _ALLOWED_MODES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"mode must be one of: {', '.join(sorted(_ALLOWED_MODES))}",
        )
    if not validate_cron_expression(body.cron_expression):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid cron expression (expected 5-field crontab syntax, e.g. '0 8 * * 1')",
        )

    task = ScheduledTask(
        user_id=current_user.id,
        name=body.name.strip(),
        prompt=body.prompt.strip(),
        cron_expression=body.cron_expression.strip(),
        model_id=(body.model_id or get_settings().default_chat_model or "auto").strip(),
        mode=mode,
        is_enabled=bool(body.is_enabled),
    )
    db.add(task)
    await db.commit()
    await db.refresh(task)
    sync_task_job(task)
    return _serialize_task(task)


@router.patch("/tasks/{task_id}")
async def update_task(
    task_id: str,
    body: UpdateTaskRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    task = await db.get(ScheduledTask, task_id)
    if task is None or task.user_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Scheduled task not found")

    if body.name is not None:
        task.name = body.name.strip()
    if body.prompt is not None:
        task.prompt = body.prompt.strip()
    if body.cron_expression is not None:
        if not validate_cron_expression(body.cron_expression):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid cron expression (expected 5-field crontab syntax)",
            )
        task.cron_expression = body.cron_expression.strip()
    if body.model_id is not None:
        task.model_id = body.model_id.strip()
    if body.mode is not None:
        mode = body.mode.strip().lower()
        if mode not in _ALLOWED_MODES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"mode must be one of: {', '.join(sorted(_ALLOWED_MODES))}",
            )
        task.mode = mode
    if body.is_enabled is not None:
        task.is_enabled = bool(body.is_enabled)

    await db.commit()
    await db.refresh(task)
    sync_task_job(task)
    return _serialize_task(task)


@router.delete("/tasks/{task_id}")
async def delete_task(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, bool]:
    task = await db.get(ScheduledTask, task_id)
    if task is None or task.user_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Scheduled task not found")
    remove_task_job(task.id)
    await db.delete(task)
    await db.commit()
    return {"ok": True}


@router.post("/tasks/{task_id}/run")
async def trigger_task_run(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    task = await db.get(ScheduledTask, task_id)
    if task is None or task.user_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Scheduled task not found")

    result = await run_task_now(task.id)
    await db.refresh(task)
    return {
        "ok": result.get("ok", False),
        "status": result.get("status", "failed"),
        "entry": result.get("entry"),
        "task": _serialize_task(task),
    }
