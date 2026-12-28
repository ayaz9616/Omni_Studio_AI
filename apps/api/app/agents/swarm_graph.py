from __future__ import annotations

import asyncio
import json
import logging
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Optional, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph

from app.agents.prompts import SWARM_ROLE_PROMPTS
from app.agents.thinking import strip_think_tags
from app.core.events import event_bus, stream_registry
from app.db.models import BackgroundJob, SwarmRun
from app.db.session import get_session_factory
from app.providers.registry import complete_text
from app.services.search.web_search import web_search

logger = logging.getLogger(__name__)

DEFAULT_SWARM_ROLES = ["researcher", "coder", "analyst", "critic"]


class SwarmState(TypedDict, total=False):
    run_id: str
    task: str
    roles: list[str]
    worker_roles: list[str]
    model_id: str
    max_rounds: int
    current_round: int
    plan_summary: str
    assignments: dict[str, dict[str, Any]]
    worker_outputs: dict[str, str]
    sources: list[dict[str, Any]]
    critique: str
    needs_refinement: bool
    final_output: str
    steps: list[dict[str, Any]]
    cancelled: bool
    error: str


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _extract_json_object(text: str) -> dict[str, Any]:
    if not text:
        return {}
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.IGNORECASE | re.DOTALL).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(cleaned[start : end + 1])
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    return {}


def serialize_swarm_run(run: SwarmRun) -> dict[str, Any]:
    return {
        "id": run.id,
        "user_id": run.user_id,
        "conversation_id": run.conversation_id,
        "task": run.task,
        "mode": run.mode,
        "status": run.status,
        "agent_config": run.agent_config or {},
        "steps": run.steps or [],
        "sources": run.sources or [],
        "final_output": run.final_output or "",
        "error": run.error or "",
        "created_at": run.created_at.isoformat() if run.created_at else _now_iso(),
        "completed_at": run.completed_at.isoformat() if run.completed_at else None,
    }


async def _persist_run(
    run_id: str,
    *,
    status: Optional[str] = None,
    steps: Optional[list[dict[str, Any]]] = None,
    sources: Optional[list[dict[str, Any]]] = None,
    final_output: Optional[str] = None,
    error: Optional[str] = None,
    completed: bool = False,
    job_id: Optional[str] = None,
    progress: Optional[float] = None,
    status_message: Optional[str] = None,
) -> None:
    factory = get_session_factory()
    async with factory() as db:
        run = await db.get(SwarmRun, run_id)
        if run:
            if status is not None:
                run.status = status
            if steps is not None:
                run.steps = list(steps)
            if sources is not None:
                run.sources = list(sources)
            if final_output is not None:
                run.final_output = final_output
            if error is not None:
                run.error = error
            if completed:
                run.completed_at = datetime.now(timezone.utc)
        if job_id:
            job = await db.get(BackgroundJob, job_id)
            if job:
                if status is not None:
                    job.status = status
                if progress is not None:
                    job.progress = progress
                if status_message is not None:
                    job.status_message = status_message
                if error is not None:
                    job.error = error
                if completed and final_output is not None:
                    job.result_json = {"run_id": run_id, "preview": final_output[:500]}
        await db.commit()


async def _emit_step(
    run_id: str,
    steps: list[dict[str, Any]],
    step: dict[str, Any],
    *,
    sources: Optional[list[dict[str, Any]]] = None,
    job_id: Optional[str] = None,
    progress: Optional[float] = None,
) -> None:
    # Upsert step by id
    updated = False
    for idx, existing in enumerate(steps):
        if existing.get("id") == step.get("id"):
            steps[idx] = dict(step)
            updated = True
            break
    if not updated:
        steps.append(dict(step))

    await _persist_run(
        run_id,
        steps=steps,
        sources=sources,
        job_id=job_id,
        progress=progress,
        status_message=f"{step.get('role', 'agent').title()}: {step.get('status', 'running')}",
    )
    await event_bus.publish(f"swarm:{run_id}", "step", {"step": step, "run_id": run_id})


async def _plan_node(state: SwarmState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    cancel_event: asyncio.Event = runtime["cancel_event"]
    job_id: Optional[str] = runtime.get("job_id")
    run_id = state["run_id"]
    steps = list(state.get("steps") or [])

    if cancel_event.is_set():
        return {"cancelled": True}

    step: dict[str, Any] = {
        "id": f"supervisor-r1",
        "agent": "Supervisor",
        "role": "supervisor",
        "title": "Task decomposition & delegation",
        "status": "running",
        "round": 1,
        "thought": "Analyzing goal and assigning specialist deliverables...",
        "output": "",
        "sources": [],
        "started_at": _now_iso(),
        "completed_at": None,
        "error": "",
    }
    await _emit_step(run_id, steps, step, job_id=job_id, progress=0.1)

    worker_roles = [r.strip().lower() for r in (state.get("worker_roles") or []) if r.strip()]
    if not worker_roles:
        worker_roles = ["researcher", "coder", "analyst"]

    prompt = (
        f"Task:\n{state['task']}\n\n"
        f"Specialist roles to assign: {', '.join(worker_roles)}\n"
        "Create concise, actionable, non-overlapping assignments."
    )

    plan_summary = state["task"][:200]
    assignments: dict[str, dict[str, Any]] = {}
    try:
        factory = get_session_factory()
        async with factory() as db:
            raw = await complete_text(
                db,
                model_id=state["model_id"],
                prompt=prompt,
                system=SWARM_ROLE_PROMPTS["supervisor"],
                temperature=0.4,
                max_tokens=1000,
            )
        clean, thought = strip_think_tags(raw)
        parsed = _extract_json_object(clean)
        if parsed.get("goal_summary"):
            plan_summary = str(parsed["goal_summary"])
        for item in parsed.get("assignments") or []:
            if not isinstance(item, dict):
                continue
            r = str(item.get("role") or "").strip().lower()
            if r:
                assignments[r] = {
                    "objective": str(item.get("objective") or state["task"]),
                    "key_questions": [str(q) for q in (item.get("key_questions") or [])[:4]],
                }
        if thought:
            step["thought"] = thought[:800]
    except Exception as exc:
        logger.warning("Supervisor planning fallback for %s: %s", run_id, exc)
        step["error"] = str(exc)[:200]

    for r in worker_roles:
        assignments.setdefault(r, {
            "objective": f"Contribute your {r} expertise to solve: {state['task']}",
            "key_questions": [],
        })

    step["status"] = "done"
    step["thought"] = plan_summary
    step["output"] = json.dumps({"goal_summary": plan_summary, "assignments": assignments}, indent=2)
    step["completed_at"] = _now_iso()
    await _emit_step(run_id, steps, step, job_id=job_id, progress=0.2)

    return {
        "plan_summary": plan_summary,
        "assignments": assignments,
        "worker_roles": worker_roles,
        "current_round": 1,
        "steps": steps,
    }


async def _execute_workers_node(state: SwarmState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    cancel_event: asyncio.Event = runtime["cancel_event"]
    job_id: Optional[str] = runtime.get("job_id")
    run_id = state["run_id"]
    steps = list(state.get("steps") or [])
    current_round = int(state.get("current_round") or 1)
    worker_roles = list(state.get("worker_roles") or ["researcher", "coder", "analyst"])
    assignments = dict(state.get("assignments") or {})
    sources = list(state.get("sources") or [])
    prev_critique = state.get("critique") or ""
    lock = asyncio.Lock()

    if cancel_event.is_set():
        return {"cancelled": True, "steps": steps}

    # Register all workers as queued initially
    worker_steps: dict[str, dict[str, Any]] = {}
    for role in worker_roles:
        wstep = {
            "id": f"{role}-r{current_round}",
            "agent": role.capitalize(),
            "role": role,
            "title": f"{role.capitalize()} contribution (round {current_round})",
            "status": "queued",
            "round": current_round,
            "thought": assignments.get(role, {}).get("objective", "")[:240],
            "output": "",
            "sources": [],
            "started_at": _now_iso(),
            "completed_at": None,
            "error": "",
        }
        worker_steps[role] = wstep
        async with lock:
            await _emit_step(run_id, steps, wstep, sources=sources, job_id=job_id, progress=0.25)

    async def _run_worker(role: str) -> tuple[str, str]:
        wstep = worker_steps[role]
        if cancel_event.is_set():
            wstep["status"] = "cancelled"
            wstep["completed_at"] = _now_iso()
            async with lock:
                await _emit_step(run_id, steps, wstep, sources=sources)
            return role, ""

        wstep["status"] = "running"
        async with lock:
            await _emit_step(run_id, steps, wstep, sources=sources)

        assignment = assignments.get(role, {"objective": state["task"], "key_questions": []})
        web_block = ""
        local_sources: list[dict[str, Any]] = []

        # Give researcher real live web grounding on round 1
        if role == "researcher" and current_round == 1 and runtime.get("enable_web_search", True):
            try:
                found = await web_search(state["task"][:240], max_results=5)
                if found:
                    async with lock:
                        next_id = len(sources) + 1
                        lines: list[str] = []
                        for item in found:
                            src = {
                                "id": next_id,
                                "title": item.get("title") or item.get("domain") or "Source",
                                "url": item.get("url") or "",
                                "snippet": item.get("snippet") or "",
                            }
                            sources.append(src)
                            local_sources.append(src)
                            lines.append(f"[{next_id}] {src['title']} ({src['url']})\n{src['snippet']}")
                            next_id += 1
                        web_block = "\n\nLive Web Sources:\n" + "\n\n".join(lines)
                        await event_bus.publish(f"swarm:{run_id}", "sources", {"sources": sources})
            except Exception as exc:
                logger.debug("Swarm researcher web search skipped: %s", exc)

        sys_prompt = SWARM_ROLE_PROMPTS.get(role, f"You are the {role.capitalize()} specialist on an AI swarm.")
        questions = "\n".join(f"- {q}" for q in (assignment.get("key_questions") or []))
        refinement_block = ""
        if current_round > 1 and prev_critique:
            refinement_block = (
                f"\n\nCritic feedback from round {current_round - 1} to address:\n{prev_critique}\n"
                "Improve and correct your prior output accordingly."
            )

        user_prompt = (
            f"Overall Task:\n{state['task']}\n\n"
            f"Plan Summary:\n{state.get('plan_summary', '')}\n\n"
            f"Your Objective ({role}):\n{assignment.get('objective', '')}\n"
            + (f"\nKey Questions:\n{questions}\n" if questions else "")
            + web_block
            + refinement_block
        )

        try:
            factory = get_session_factory()
            async with factory() as db:
                raw = await complete_text(
                    db,
                    model_id=state["model_id"],
                    prompt=user_prompt,
                    system=sys_prompt,
                    temperature=0.5,
                    max_tokens=2000,
                )
            clean, thought = strip_think_tags(raw)
            wstep["status"] = "done"
            wstep["thought"] = (thought[:800] if thought else assignment.get("objective", "")[:240])
            wstep["output"] = clean
            wstep["sources"] = local_sources
            wstep["completed_at"] = _now_iso()
            async with lock:
                await _emit_step(run_id, steps, wstep, sources=sources, job_id=job_id, progress=0.55)
            return role, clean
        except Exception as exc:
            err = str(exc)[:300]
            wstep["status"] = "error"
            wstep["error"] = err
            wstep["output"] = f"Error: {err}"
            wstep["completed_at"] = _now_iso()
            async with lock:
                await _emit_step(run_id, steps, wstep, sources=sources)
            return role, f"[Error from {role}: {err}]"

    results = await asyncio.gather(*(_run_worker(r) for r in worker_roles))
    worker_outputs = dict(state.get("worker_outputs") or {})
    for role, out in results:
        if out:
            worker_outputs[role] = out

    return {
        "worker_outputs": worker_outputs,
        "sources": sources,
        "steps": steps,
        "cancelled": cancel_event.is_set(),
    }


async def _critique_node(state: SwarmState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    cancel_event: asyncio.Event = runtime["cancel_event"]
    job_id: Optional[str] = runtime.get("job_id")
    run_id = state["run_id"]
    steps = list(state.get("steps") or [])
    current_round = int(state.get("current_round") or 1)
    max_rounds = int(state.get("max_rounds") or 1)

    if cancel_event.is_set():
        return {"cancelled": True, "steps": steps}

    step: dict[str, Any] = {
        "id": f"critic-r{current_round}",
        "agent": "Critic",
        "role": "critic",
        "title": f"Verification & QA review (round {current_round})",
        "status": "running",
        "round": current_round,
        "thought": "Auditing worker outputs for gaps, contradictions, and defects...",
        "output": "",
        "sources": [],
        "started_at": _now_iso(),
        "completed_at": None,
        "error": "",
    }
    await _emit_step(run_id, steps, step, job_id=job_id, progress=0.72)

    combined = "\n\n".join(
        f"### {role.upper()}\n{text}" for role, text in (state.get("worker_outputs") or {}).items()
    )
    prompt = f"Task:\n{state['task']}\n\nSpecialist Outputs:\n{combined[:14000]}"

    critique_text = ""
    needs_refinement = False
    try:
        factory = get_session_factory()
        async with factory() as db:
            raw = await complete_text(
                db,
                model_id=state["model_id"],
                prompt=prompt,
                system=SWARM_ROLE_PROMPTS["critic"],
                temperature=0.3,
                max_tokens=1500,
            )
        critique_text, thought = strip_think_tags(raw)
        if thought:
            step["thought"] = thought[:800]
        if current_round < max_rounds and re.search(r"NEEDS_REFINEMENT\s*:\s*yes", critique_text, re.IGNORECASE):
            needs_refinement = True
        step["status"] = "done"
        step["output"] = critique_text
        step["completed_at"] = _now_iso()
    except Exception as exc:
        err = str(exc)[:300]
        critique_text = f"Critic pass unavailable: {err}"
        step["status"] = "error"
        step["error"] = err
        step["output"] = critique_text
        step["completed_at"] = _now_iso()

    await _emit_step(run_id, steps, step, job_id=job_id, progress=0.82)

    return {
        "critique": critique_text,
        "needs_refinement": needs_refinement,
        "current_round": current_round + (1 if needs_refinement else 0),
        "steps": steps,
    }


async def _synthesize_node(state: SwarmState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    cancel_event: asyncio.Event = runtime["cancel_event"]
    job_id: Optional[str] = runtime.get("job_id")
    run_id = state["run_id"]
    steps = list(state.get("steps") or [])

    if cancel_event.is_set():
        return {"cancelled": True, "steps": steps}

    step: dict[str, Any] = {
        "id": "synthesizer-final",
        "agent": "Synthesizer",
        "role": "synthesizer",
        "title": "Final synthesis & integration",
        "status": "running",
        "round": int(state.get("current_round") or 1),
        "thought": "Merging verified specialist findings and resolving critic notes...",
        "output": "",
        "sources": [],
        "started_at": _now_iso(),
        "completed_at": None,
        "error": "",
    }
    await _emit_step(run_id, steps, step, job_id=job_id, progress=0.9)

    combined = "\n\n".join(
        f"### {role.upper()}\n{text}" for role, text in (state.get("worker_outputs") or {}).items()
    )
    sources = list(state.get("sources") or [])
    sources_block = ""
    if sources:
        sources_block = "\n\nSources:\n" + "\n".join(
            f"[{s['id']}] {s['title']} — {s['url']}" for s in sources
        )

    prompt = (
        f"User Task:\n{state['task']}\n\n"
        f"Specialist Contributions:\n{combined[:14000]}\n\n"
        f"Critic Verification Review:\n{(state.get('critique') or '')[:4000]}"
        + sources_block
    )

    final_output = ""
    error_msg = ""
    try:
        factory = get_session_factory()
        async with factory() as db:
            raw = await complete_text(
                db,
                model_id=state["model_id"],
                prompt=prompt,
                system=SWARM_ROLE_PROMPTS["synthesizer"],
                temperature=0.4,
                max_tokens=3000,
            )
        final_output, thought = strip_think_tags(raw)
        if thought:
            step["thought"] = thought[:800]
        step["status"] = "done"
        step["output"] = final_output
        step["completed_at"] = _now_iso()
    except Exception as exc:
        error_msg = str(exc)[:300]
        step["status"] = "error"
        step["error"] = error_msg
        step["completed_at"] = _now_iso()
        # Fall back to stitching worker outputs so user still receives value
        final_output = combined

    await _emit_step(run_id, steps, step, sources=sources, job_id=job_id, progress=0.98)

    return {
        "final_output": final_output,
        "steps": steps,
        "error": error_msg,
    }


def _should_refine(state: SwarmState) -> str:
    if state.get("cancelled"):
        return END
    if state.get("needs_refinement"):
        return "execute_workers"
    return "synthesize"


_SWARM_GRAPH: Any = None


def get_swarm_graph() -> Any:
    global _SWARM_GRAPH
    if _SWARM_GRAPH is None:
        builder = StateGraph(SwarmState)
        builder.add_node("plan", _plan_node)
        builder.add_node("execute_workers", _execute_workers_node)
        builder.add_node("critique", _critique_node)
        builder.add_node("synthesize", _synthesize_node)

        builder.add_edge(START, "plan")
        builder.add_edge("plan", "execute_workers")
        builder.add_edge("execute_workers", "critique")
        builder.add_conditional_edges("critique", _should_refine, ["execute_workers", "synthesize", END])
        builder.add_edge("synthesize", END)
        _SWARM_GRAPH = builder.compile()
    return _SWARM_GRAPH


async def execute_swarm_run(
    *,
    run_id: str,
    task: str,
    roles: Optional[list[str]] = None,
    model_id: str = "auto",
    max_rounds: int = 1,
    enable_web_search: bool = True,
    job_id: Optional[str] = None,
) -> dict[str, Any]:
    """Execute a SwarmRun end-to-end, persisting steps and publishing SSE events."""
    reg_key = f"swarm:{run_id}"
    cancel_event = stream_registry.register(reg_key)

    cleaned_roles = [r.strip().lower() for r in (roles or DEFAULT_SWARM_ROLES) if r and r.strip()]
    if not cleaned_roles:
        cleaned_roles = list(DEFAULT_SWARM_ROLES)
    worker_roles = [r for r in cleaned_roles if r not in ("supervisor", "critic", "synthesizer")]
    if not worker_roles:
        worker_roles = ["researcher", "coder", "analyst"]

    await _persist_run(run_id, status="running", job_id=job_id, progress=0.05, status_message="Starting swarm...")
    await event_bus.publish(reg_key, "status", {"run_id": run_id, "status": "running"})

    initial_state: SwarmState = {
        "run_id": run_id,
        "task": task,
        "roles": cleaned_roles,
        "worker_roles": worker_roles,
        "model_id": model_id or "auto",
        "max_rounds": max(1, min(int(max_rounds or 1), 3)),
        "current_round": 1,
        "steps": [],
        "sources": [],
        "worker_outputs": {},
        "cancelled": False,
        "error": "",
    }

    try:
        graph = get_swarm_graph()
        config: RunnableConfig = {
            "configurable": {
                "runtime": {
                    "cancel_event": cancel_event,
                    "job_id": job_id,
                    "enable_web_search": enable_web_search,
                }
            }
        }
        result = dict(await graph.ainvoke(initial_state, config=config))
        if result.get("cancelled") or cancel_event.is_set():
            await _persist_run(
                run_id,
                status="cancelled",
                steps=result.get("steps"),
                sources=result.get("sources"),
                completed=True,
                job_id=job_id,
                progress=1.0,
                status_message="Cancelled",
            )
            await event_bus.publish(reg_key, "done", {"run_id": run_id, "status": "cancelled", "final_output": ""})
            return {"status": "cancelled", "final_output": "", "sources": result.get("sources") or []}

        final_out = result.get("final_output") or ""
        err = result.get("error") or ""
        final_status = "completed" if final_out else "failed"
        await _persist_run(
            run_id,
            status=final_status,
            steps=result.get("steps"),
            sources=result.get("sources"),
            final_output=final_out,
            error=err,
            completed=True,
            job_id=job_id,
            progress=1.0,
            status_message="Completed" if final_status == "completed" else f"Failed: {err[:120]}",
        )
        await event_bus.publish(reg_key, "done", {
            "run_id": run_id,
            "status": final_status,
            "final_output": final_out,
            "sources": result.get("sources") or [],
            "error": err,
        })
        return {"status": final_status, "final_output": final_out, "sources": result.get("sources") or []}
    except Exception as exc:
        logger.exception("Swarm run %s failed: %s", run_id, exc)
        err = str(exc)[:400]
        await _persist_run(
            run_id,
            status="failed",
            error=err,
            completed=True,
            job_id=job_id,
            progress=1.0,
            status_message=f"Failed: {err[:120]}",
        )
        await event_bus.publish(reg_key, "error", {"run_id": run_id, "message": err})
        return {"status": "failed", "final_output": "", "error": err}
    finally:
        stream_registry.unregister(reg_key)


def _unused_uuid() -> str:  # pragma: no cover - retained only if needed
    return str(uuid.uuid4())
