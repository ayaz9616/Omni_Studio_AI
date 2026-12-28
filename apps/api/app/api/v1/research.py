from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.research_graph import execute_research_run
from app.agents.swarm_graph import serialize_swarm_run
from app.api.deps import get_current_user
from app.core.config import get_settings
from app.core.events import event_bus, sse_format, stream_registry
from app.db.models import BackgroundJob, SwarmRun, User
from app.db.session import get_db

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/research", tags=["research"])

_RUN_TASKS: set[asyncio.Task[Any]] = set()
_TERMINAL_STATUSES = {"completed", "failed", "cancelled"}


class CreateResearchRunRequest(BaseModel):
    query: str = Field(..., min_length=1)
    depth: str = Field(default="standard")  # quick | standard | deep
    model_id: Optional[str] = None
    conversation_id: Optional[str] = None
    background: bool = False


@router.post("/runs")
async def create_research_run(
    body: CreateResearchRunRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    depth = (body.depth or "standard").strip().lower()
    if depth not in ("quick", "standard", "deep"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="depth must be one of: quick, standard, deep",
        )
    model_id = (body.model_id or get_settings().default_chat_model or "auto").strip()

    job_id: Optional[str] = None
    if body.background:
        job = BackgroundJob(
            user_id=current_user.id,
            job_type="research",
            title=f"Research: {body.query[:80]}",
            status="queued",
            progress=0.0,
            status_message="Queued",
        )
        db.add(job)
        await db.flush()
        job_id = job.id

    run = SwarmRun(
        user_id=current_user.id,
        conversation_id=body.conversation_id,
        task=body.query.strip(),
        mode="research",
        status="queued",
        agent_config={
            "depth": depth,
            "model_id": model_id,
            "background": body.background,
            "job_id": job_id,
        },
        steps=[],
        sources=[],
    )
    db.add(run)
    await db.commit()
    await db.refresh(run)

    task = asyncio.create_task(
        execute_research_run(
            run_id=run.id,
            query=run.task,
            depth=depth,
            model_id=model_id,
            job_id=job_id,
        )
    )
    _RUN_TASKS.add(task)
    task.add_done_callback(_RUN_TASKS.discard)

    return {"run": serialize_swarm_run(run)}


@router.get("/runs")
async def list_research_runs(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    stmt = (
        select(SwarmRun)
        .where(SwarmRun.user_id == current_user.id, SwarmRun.mode == "research")
        .order_by(SwarmRun.created_at.desc())
        .limit(50)
    )
    runs = list((await db.execute(stmt)).scalars().all())
    return [serialize_swarm_run(r) for r in runs]


@router.get("/runs/{run_id}")
async def get_research_run(
    run_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    run = await db.get(SwarmRun, run_id)
    if run is None or run.user_id != current_user.id or run.mode != "research":
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Research run not found")
    return serialize_swarm_run(run)


@router.get("/runs/{run_id}/stream")
async def stream_research_run(
    run_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> StreamingResponse:
    run = await db.get(SwarmRun, run_id)
    if run is None or run.user_id != current_user.id or run.mode != "research":
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Research run not found")

    channel = f"research:{run_id}"

    async def event_generator():
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=512)

        async def _pump() -> None:
            async for msg in event_bus.subscribe(channel):
                try:
                    queue.put_nowait(msg)
                except asyncio.QueueFull:
                    pass

        pump_task = asyncio.create_task(_pump())
        try:
            await asyncio.sleep(0)
            await db.refresh(run)
            snap = serialize_swarm_run(run)
            yield sse_format("init", {"run": snap})
            for step in snap["steps"]:
                yield sse_format("step", {"step": step, "run_id": run_id})
            if snap["sources"]:
                yield sse_format("sources", {"sources": snap["sources"]})

            if snap["status"] in _TERMINAL_STATUSES:
                if snap["status"] == "failed":
                    yield sse_format("error", {"run_id": run_id, "message": snap["error"] or "Research run failed"})
                else:
                    yield sse_format("done", {
                        "run_id": run_id,
                        "status": snap["status"],
                        "final_output": snap["final_output"],
                        "sources": snap["sources"],
                    })
                return

            while True:
                try:
                    msg = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                ev = msg["event"]
                data = msg["data"]
                yield sse_format(ev, data)
                if ev in ("done", "error"):
                    break
        finally:
            pump_task.cancel()

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/runs/{run_id}/cancel")
async def cancel_research_run(
    run_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    run = await db.get(SwarmRun, run_id)
    if run is None or run.user_id != current_user.id or run.mode != "research":
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Research run not found")

    cancelled_live = stream_registry.cancel(f"research:{run_id}")
    if run.status not in _TERMINAL_STATUSES:
        run.status = "cancelled"
        run.completed_at = datetime.now(timezone.utc)
        await db.commit()
        await db.refresh(run)
        await event_bus.publish(f"research:{run_id}", "done", {"run_id": run_id, "status": "cancelled"})

    return {"ok": True, "cancelled_live": cancelled_live, "run": serialize_swarm_run(run)}
