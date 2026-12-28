from __future__ import annotations

import asyncio
from typing import Any, AsyncIterator, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.events import event_bus, sse_format
from app.db.models import BackgroundJob, User
from app.db.session import get_db

router = APIRouter(prefix="/jobs", tags=["jobs"])


def serialize_job(j: BackgroundJob) -> dict[str, Any]:
    return {
        "id": j.id,
        "user_id": j.user_id,
        "job_type": j.job_type,
        "title": j.title,
        "status": j.status,
        "progress": j.progress,
        "status_message": j.status_message,
        "result_json": j.result_json or {},
        "error": j.error,
        "created_at": j.created_at.isoformat() if j.created_at else None,
        "updated_at": j.updated_at.isoformat() if j.updated_at else None,
    }


@router.get("")
async def list_jobs(
    status_filter: Optional[str] = Query(default=None, alias="status"),
    job_type: Optional[str] = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    stmt = select(BackgroundJob).where(BackgroundJob.user_id == user.id)
    if status_filter and status_filter != "all":
        stmt = stmt.where(BackgroundJob.status == status_filter)
    if job_type:
        stmt = stmt.where(BackgroundJob.job_type == job_type)
    stmt = stmt.order_by(desc(BackgroundJob.created_at)).limit(limit)
    res = await db.execute(stmt)
    return [serialize_job(j) for j in res.scalars().all()]


@router.get("/stream")
async def stream_jobs(
    request: Request,
    user: User = Depends(get_current_user),
) -> StreamingResponse:
    channel = f"jobs:{user.id}"

    async def event_generator() -> AsyncIterator[str]:
        yield sse_format("connected", {"channel": channel, "user_id": user.id})
        sub = event_bus.subscribe(channel)
        try:
            while True:
                if await request.is_disconnected():
                    break
                try:
                    msg = await asyncio.wait_for(sub.__anext__(), timeout=20.0)
                    yield sse_format(msg["event"], msg["data"])
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                except StopAsyncIteration:
                    break
        finally:
            await sub.aclose()

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/{job_id}")
async def get_job(
    job_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    job = (
        await db.execute(
            select(BackgroundJob).where(BackgroundJob.id == job_id, BackgroundJob.user_id == user.id)
        )
    ).scalar_one_or_none()
    if job is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found")
    return serialize_job(job)


@router.post("/{job_id}/cancel")
async def cancel_job(
    job_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    job = (
        await db.execute(
            select(BackgroundJob).where(BackgroundJob.id == job_id, BackgroundJob.user_id == user.id)
        )
    ).scalar_one_or_none()
    if job is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found")

    if job.status in ("completed", "failed", "cancelled"):
        return serialize_job(job)

    job.status = "cancelled"
    job.status_message = "Cancelled by user"
    await db.commit()
    await db.refresh(job)
    serialized = serialize_job(job)
    await event_bus.publish(f"jobs:{user.id}", "job_updated", {"job": serialized})
    return serialized
