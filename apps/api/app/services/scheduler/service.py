from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any, Optional

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from sqlalchemy import select

from app.agents.research_graph import execute_research_run
from app.agents.swarm_graph import execute_swarm_run
from app.agents.thinking import strip_think_tags
from app.core.events import event_bus
from app.db.models import BackgroundJob, ScheduledTask, SwarmRun
from app.db.session import get_session_factory
from app.providers.registry import complete_text

logger = logging.getLogger(__name__)

_scheduler: Optional[AsyncIOScheduler] = None
_MAX_HISTORY = 50


def _job_id_for_task(task_id: str) -> str:
    return f"scheduled_task:{task_id}"


def validate_cron_expression(expr: str) -> bool:
    try:
        CronTrigger.from_crontab((expr or "").strip(), timezone="UTC")
        return True
    except Exception:
        return False


def get_next_run_iso(task_id: str) -> Optional[str]:
    if _scheduler is None:
        return None
    job = _scheduler.get_job(_job_id_for_task(task_id))
    if job is None or job.next_run_time is None:
        return None
    return job.next_run_time.isoformat()


def remove_task_job(task_id: str) -> None:
    if _scheduler is None:
        return
    jid = _job_id_for_task(task_id)
    if _scheduler.get_job(jid) is not None:
        try:
            _scheduler.remove_job(jid)
        except Exception as exc:
            logger.debug("Failed removing scheduler job %s: %s", jid, exc)


def sync_task_job(task: ScheduledTask) -> None:
    """Register, update, or remove the APScheduler cron job for a ScheduledTask."""
    if _scheduler is None:
        return
    jid = _job_id_for_task(task.id)
    remove_task_job(task.id)
    if not task.is_enabled:
        return
    try:
        trigger = CronTrigger.from_crontab(task.cron_expression.strip(), timezone="UTC")
    except Exception as exc:
        logger.warning("Invalid cron expression %r for task %s: %s", task.cron_expression, task.id, exc)
        return
    _scheduler.add_job(
        run_task_now,
        trigger=trigger,
        id=jid,
        args=[task.id],
        replace_existing=True,
        coalesce=True,
        max_instances=1,
        misfire_grace_time=300,
    )
    logger.info("Scheduled task %s (%s) with cron %r", task.id, task.name, task.cron_expression)


async def run_task_now(task_id: str) -> dict[str, Any]:
    """Execute a ScheduledTask immediately in chat, research, or swarm mode."""
    factory = get_session_factory()
    started_at = datetime.now(timezone.utc)

    async with factory() as db:
        task = await db.get(ScheduledTask, task_id)
        if task is None:
            return {"ok": False, "status": "error", "error": "Task not found"}
        user_id = task.user_id
        task_name = task.name
        prompt = task.prompt
        model_id = task.model_id or "auto"
        mode = (task.mode or "chat").lower()

        bg_job = BackgroundJob(
            user_id=user_id,
            job_type="schedule",
            title=f"Scheduled: {task_name}",
            status="running",
            progress=0.1,
            status_message=f"Running {mode} automation...",
        )
        db.add(bg_job)
        await db.commit()
        await db.refresh(bg_job)
        bg_job_id = bg_job.id

    status = "completed"
    result_text = ""
    error_msg = ""
    linked_run_id: Optional[str] = None

    try:
        if mode == "research":
            async with factory() as db:
                run = SwarmRun(
                    user_id=user_id,
                    task=prompt,
                    mode="research",
                    status="queued",
                    agent_config={"depth": "standard", "model_id": model_id, "scheduled_task_id": task_id},
                )
                db.add(run)
                await db.commit()
                await db.refresh(run)
                linked_run_id = run.id
            outcome = await execute_research_run(
                run_id=linked_run_id,
                query=prompt,
                depth="standard",
                model_id=model_id,
                job_id=bg_job_id,
            )
            status = str(outcome.get("status") or "completed")
            result_text = str(outcome.get("final_output") or "")
            error_msg = str(outcome.get("error") or "")
        elif mode == "swarm":
            async with factory() as db:
                run = SwarmRun(
                    user_id=user_id,
                    task=prompt,
                    mode="swarm",
                    status="queued",
                    agent_config={"model_id": model_id, "roles": ["researcher", "coder", "analyst", "critic"], "scheduled_task_id": task_id},
                )
                db.add(run)
                await db.commit()
                await db.refresh(run)
                linked_run_id = run.id
            outcome = await execute_swarm_run(
                run_id=linked_run_id,
                task=prompt,
                model_id=model_id,
                job_id=bg_job_id,
            )
            status = str(outcome.get("status") or "completed")
            result_text = str(outcome.get("final_output") or "")
            error_msg = str(outcome.get("error") or "")
        else:
            async with factory() as db:
                raw = await complete_text(
                    db,
                    model_id=model_id,
                    prompt=prompt,
                    system="You are OmniStudio AI executing a scheduled automation task. Deliver a clear, concise, actionable result in Markdown.",
                    temperature=0.5,
                    max_tokens=2000,
                )
            clean, _ = strip_think_tags(raw)
            result_text = clean or raw
            status = "completed"
    except Exception as exc:
        logger.exception("Scheduled task %s failed: %s", task_id, exc)
        status = "failed"
        error_msg = str(exc)[:400]

    finished_at = datetime.now(timezone.utc)
    entry: dict[str, Any] = {
        "ran_at": started_at.isoformat(),
        "finished_at": finished_at.isoformat(),
        "status": status,
        "mode": mode,
        "summary": (result_text[:400] if result_text else error_msg[:400]),
        "run_id": linked_run_id,
        "error": error_msg,
    }

    async with factory() as db:
        task = await db.get(ScheduledTask, task_id)
        if task:
            history = list(task.run_history or [])
            history.append(entry)
            task.run_history = history[-_MAX_HISTORY:]
            task.last_run_at = started_at
            task.last_status = status
            task.last_result = (result_text[:8000] if result_text else error_msg[:1000])
        bg_job = await db.get(BackgroundJob, bg_job_id)
        if bg_job:
            bg_job.status = status
            bg_job.progress = 1.0
            bg_job.status_message = "Completed" if status == "completed" else f"Failed: {error_msg[:120]}"
            bg_job.error = error_msg
            bg_job.result_json = {"task_id": task_id, "run_id": linked_run_id, "preview": entry["summary"]}
        await db.commit()

    await event_bus.publish(
        f"jobs:{user_id}",
        "job_update",
        {
            "job_id": bg_job_id,
            "job_type": "schedule",
            "title": f"Scheduled: {task_name}",
            "status": status,
            "progress": 1.0,
            "task_id": task_id,
            "run_id": linked_run_id,
            "preview": entry["summary"],
        },
    )

    return {"ok": status == "completed", "status": status, "entry": entry, "run_id": linked_run_id}


async def start_scheduler() -> None:
    """Start APScheduler AsyncIOScheduler and load all enabled ScheduledTask rows."""
    global _scheduler
    if _scheduler is not None and _scheduler.running:
        return
    _scheduler = AsyncIOScheduler(timezone="UTC")
    _scheduler.start()
    try:
        factory = get_session_factory()
        async with factory() as db:
            stmt = select(ScheduledTask).where(ScheduledTask.is_enabled.is_(True))
            tasks = list((await db.execute(stmt)).scalars().all())
        for task in tasks:
            sync_task_job(task)
        logger.info("Scheduler started with %d enabled tasks.", len(tasks))
    except Exception as exc:
        logger.exception("Failed loading scheduled tasks on startup: %s", exc)


async def stop_scheduler() -> None:
    """Stop APScheduler cleanly."""
    global _scheduler
    if _scheduler is not None:
        try:
            _scheduler.shutdown(wait=False)
        except Exception as exc:
            logger.debug("Error shutting down scheduler: %s", exc)
        _scheduler = None
        logger.info("Scheduler stopped.")
