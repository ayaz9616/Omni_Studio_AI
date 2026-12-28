from __future__ import annotations

import asyncio
import json
import logging
import re
from datetime import datetime, timezone
from typing import Any, Optional, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph

from app.agents.prompts import (
    RESEARCH_ANALYZER_PROMPT,
    RESEARCH_PLANNER_PROMPT,
    RESEARCH_WRITER_PROMPT,
)
from app.agents.thinking import ThinkTagParser, strip_think_tags
from app.core.events import event_bus, stream_registry
from app.db.models import BackgroundJob, SwarmRun
from app.db.session import get_session_factory
from app.providers.registry import complete_text, stream_chat_completion
from app.services.search.web_search import deduplicate_results, fetch_pages_concurrent, web_search

logger = logging.getLogger(__name__)

_DEPTH_CONFIG: dict[str, dict[str, int]] = {
    "quick": {"queries": 3, "max_pages": 4, "results_per_query": 4, "page_chars": 4500},
    "standard": {"queries": 6, "max_pages": 8, "results_per_query": 5, "page_chars": 5500},
    "deep": {"queries": 9, "max_pages": 12, "results_per_query": 6, "page_chars": 6500},
}


class ResearchState(TypedDict, total=False):
    run_id: str
    query: str
    depth: str
    model_id: str
    planned_queries: list[str]
    search_results: list[dict[str, Any]]
    sources: list[dict[str, Any]]
    page_contents: list[dict[str, Any]]
    analysis: str
    final_output: str
    steps: list[dict[str, Any]]
    cancelled: bool
    error: str


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse_queries(raw: str, topic: str, desired: int) -> list[str]:
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", (raw or "").strip(), flags=re.IGNORECASE | re.DOTALL).strip()
    queries: list[str] = []
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(cleaned[start : end + 1])
            vals = obj.get("queries")
            if isinstance(vals, list):
                queries = [str(q).strip() for q in vals if str(q).strip()]
        except Exception:
            pass
    if not queries:
        for line in cleaned.splitlines():
            item = re.sub(r"^[\-\*\d\.\)\s]+", "", line).strip().strip('"')
            if 5 <= len(item) <= 180 and "{" not in item and "}" not in item:
                queries.append(item)
    if not queries:
        queries = [
            topic,
            f"{topic} latest developments",
            f"{topic} comparison trade-offs",
            f"{topic} technical overview benchmarks",
            f"{topic} risks limitations criticisms",
            f"{topic} official documentation primary sources",
            f"{topic} case studies real-world adoption",
            f"{topic} future outlook",
            f"{topic} expert analysis",
        ]
    # Deduplicate preserving order
    seen: set[str] = set()
    unique: list[str] = []
    for q in queries:
        k = q.lower()
        if k not in seen:
            seen.add(k)
            unique.append(q)
    return unique[:desired]


async def _persist_research(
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
    for idx, existing in enumerate(steps):
        if existing.get("id") == step.get("id"):
            steps[idx] = dict(step)
            break
    else:
        steps.append(dict(step))

    await _persist_research(
        run_id,
        steps=steps,
        sources=sources,
        job_id=job_id,
        progress=progress,
        status_message=step.get("title", "Researching..."),
    )
    await event_bus.publish(f"research:{run_id}", "step", {"step": step, "run_id": run_id})


async def _plan_node(state: ResearchState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    cancel_event: asyncio.Event = runtime["cancel_event"]
    job_id: Optional[str] = runtime.get("job_id")
    run_id = state["run_id"]
    steps = list(state.get("steps") or [])

    if cancel_event.is_set():
        return {"cancelled": True}

    depth_cfg = _DEPTH_CONFIG.get(state.get("depth") or "standard", _DEPTH_CONFIG["standard"])
    desired_n = depth_cfg["queries"]

    step: dict[str, Any] = {
        "id": "plan",
        "agent": "Planner",
        "role": "planner",
        "title": f"Planning {desired_n} search queries",
        "status": "running",
        "thought": f"Decomposing topic for {state.get('depth', 'standard')} research...",
        "output": "",
        "started_at": _now_iso(),
        "completed_at": None,
        "error": "",
    }
    await _emit_step(run_id, steps, step, job_id=job_id, progress=0.1)

    queries: list[str] = []
    try:
        factory = get_session_factory()
        async with factory() as db:
            raw = await complete_text(
                db,
                model_id=state["model_id"],
                prompt=f"Research topic: {state['query']}\nDesired number of queries N: {desired_n}",
                system=RESEARCH_PLANNER_PROMPT,
                temperature=0.4,
                max_tokens=600,
            )
        clean, thought = strip_think_tags(raw)
        if thought:
            step["thought"] = thought[:600]
        queries = _parse_queries(clean, state["query"], desired_n)
    except Exception as exc:
        logger.warning("Research query planning fallback: %s", exc)
        queries = _parse_queries("", state["query"], desired_n)

    step["status"] = "done"
    step["output"] = "\n".join(f"- {q}" for q in queries)
    step["completed_at"] = _now_iso()
    await _emit_step(run_id, steps, step, job_id=job_id, progress=0.18)

    return {"planned_queries": queries, "steps": steps}


async def _search_node(state: ResearchState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    cancel_event: asyncio.Event = runtime["cancel_event"]
    job_id: Optional[str] = runtime.get("job_id")
    run_id = state["run_id"]
    steps = list(state.get("steps") or [])

    if cancel_event.is_set():
        return {"cancelled": True, "steps": steps}

    depth_cfg = _DEPTH_CONFIG.get(state.get("depth") or "standard", _DEPTH_CONFIG["standard"])
    queries = list(state.get("planned_queries") or [state["query"]])

    step: dict[str, Any] = {
        "id": "search",
        "agent": "Searcher",
        "role": "researcher",
        "title": f"Searching web across {len(queries)} queries",
        "status": "running",
        "thought": "Querying search engines concurrently and deduplicating URLs...",
        "output": "",
        "started_at": _now_iso(),
        "completed_at": None,
        "error": "",
    }
    await _emit_step(run_id, steps, step, job_id=job_id, progress=0.28)

    sem = asyncio.Semaphore(4)

    async def _one(q: str) -> list[dict[str, Any]]:
        if cancel_event.is_set():
            return []
        async with sem:
            try:
                return await web_search(q, max_results=depth_cfg["results_per_query"])
            except Exception as exc:
                logger.debug("Research search failed for %r: %s", q, exc)
                return []

    batches = await asyncio.gather(*(_one(q) for q in queries))
    combined: list[dict[str, Any]] = []
    for batch in batches:
        combined.extend(batch)

    deduped = deduplicate_results(combined)
    max_sources = max(depth_cfg["max_pages"] + 6, 10)
    top_results = deduped[:max_sources]

    sources: list[dict[str, Any]] = []
    for idx, item in enumerate(top_results, start=1):
        sources.append({
            "id": idx,
            "title": item.get("title") or item.get("domain") or f"Source {idx}",
            "url": item.get("url") or "",
            "domain": item.get("domain") or "",
            "snippet": item.get("snippet") or "",
            "read_ok": False,
        })

    step["status"] = "done"
    step["output"] = f"Collected {len(sources)} unique sources from {len(combined)} raw hits."
    step["completed_at"] = _now_iso()
    await _emit_step(run_id, steps, step, sources=sources, job_id=job_id, progress=0.42)
    await event_bus.publish(f"research:{run_id}", "sources", {"sources": sources})

    return {"search_results": top_results, "sources": sources, "steps": steps}


async def _read_pages_node(state: ResearchState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    cancel_event: asyncio.Event = runtime["cancel_event"]
    job_id: Optional[str] = runtime.get("job_id")
    run_id = state["run_id"]
    steps = list(state.get("steps") or [])
    sources = list(state.get("sources") or [])

    if cancel_event.is_set():
        return {"cancelled": True, "steps": steps}

    depth_cfg = _DEPTH_CONFIG.get(state.get("depth") or "standard", _DEPTH_CONFIG["standard"])
    target_sources = sources[: depth_cfg["max_pages"]]
    urls = [s["url"] for s in target_sources if s.get("url")]

    step: dict[str, Any] = {
        "id": "read_pages",
        "agent": "Reader",
        "role": "extractor",
        "title": f"Reading {len(urls)} web pages",
        "status": "running",
        "thought": "Fetching clean article text asynchronously with graceful error skipping...",
        "output": "",
        "started_at": _now_iso(),
        "completed_at": None,
        "error": "",
    }
    await _emit_step(run_id, steps, step, sources=sources, job_id=job_id, progress=0.52)

    pages = await fetch_pages_concurrent(
        urls,
        max_chars=depth_cfg["page_chars"],
        concurrency=4,
        timeout=12.0,
    ) if urls else []

    by_url = {p.get("url"): p for p in pages}
    ok_count = 0
    page_contents: list[dict[str, Any]] = []
    for s in target_sources:
        orig_url = s.get("url")
        p = by_url.get(orig_url)
        # Handle redirected URL lookup by index if needed
        if p is None and urls:
            try:
                p = pages[urls.index(orig_url)]
            except (ValueError, IndexError):
                p = None
        if p and p.get("ok") and p.get("text"):
            s["read_ok"] = True
            ok_count += 1
            page_contents.append({
                "id": s["id"],
                "title": p.get("title") or s["title"],
                "url": orig_url,
                "text": p["text"],
                "source_type": "full_page",
            })
        elif s.get("snippet"):
            page_contents.append({
                "id": s["id"],
                "title": s["title"],
                "url": orig_url,
                "text": s["snippet"],
                "source_type": "snippet",
            })

    # Include remaining sources' snippets
    for s in sources[depth_cfg["max_pages"] :]:
        if s.get("snippet"):
            page_contents.append({
                "id": s["id"],
                "title": s["title"],
                "url": s["url"],
                "text": s["snippet"],
                "source_type": "snippet",
            })

    step["status"] = "done"
    step["output"] = f"Extracted full text from {ok_count}/{len(urls)} pages; retained {len(page_contents)} evidence records."
    step["completed_at"] = _now_iso()
    await _emit_step(run_id, steps, step, sources=sources, job_id=job_id, progress=0.66)
    await event_bus.publish(f"research:{run_id}", "sources", {"sources": sources})

    return {"page_contents": page_contents, "sources": sources, "steps": steps}


async def _analyze_node(state: ResearchState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    cancel_event: asyncio.Event = runtime["cancel_event"]
    job_id: Optional[str] = runtime.get("job_id")
    run_id = state["run_id"]
    steps = list(state.get("steps") or [])

    if cancel_event.is_set():
        return {"cancelled": True, "steps": steps}

    step: dict[str, Any] = {
        "id": "analyze",
        "agent": "Analyst",
        "role": "analyst",
        "title": "Cross-checking evidence & claims",
        "status": "running",
        "thought": "Synthesizing consensus, contradictions, and verified source claims...",
        "output": "",
        "started_at": _now_iso(),
        "completed_at": None,
        "error": "",
    }
    await _emit_step(run_id, steps, step, job_id=job_id, progress=0.74)

    evidence_blocks: list[str] = []
    total_chars = 0
    for rec in state.get("page_contents") or []:
        chunk = f"[{rec['id']}] {rec['title']} ({rec['url']}) [{rec['source_type']}]\n{rec['text'][:3000]}"
        if total_chars + len(chunk) > 28000:
            break
        evidence_blocks.append(chunk)
        total_chars += len(chunk)

    if not evidence_blocks:
        step["status"] = "done"
        step["output"] = "No live web evidence retrieved; report will rely on general knowledge with explicit caveats."
        step["completed_at"] = _now_iso()
        await _emit_step(run_id, steps, step, job_id=job_id, progress=0.82)
        return {"analysis": step["output"], "steps": steps}

    prompt = (
        f"Research Topic:\n{state['query']}\n\n"
        f"Collected Sources:\n\n" + "\n\n---\n\n".join(evidence_blocks)
    )
    analysis = ""
    try:
        factory = get_session_factory()
        async with factory() as db:
            raw = await complete_text(
                db,
                model_id=state["model_id"],
                prompt=prompt,
                system=RESEARCH_ANALYZER_PROMPT,
                temperature=0.3,
                max_tokens=2200,
            )
        analysis, thought = strip_think_tags(raw)
        if thought:
            step["thought"] = thought[:600]
        step["status"] = "done"
        step["output"] = analysis
    except Exception as exc:
        err = str(exc)[:250]
        analysis = "Cross-check pass failed; use raw numbered sources below."
        step["status"] = "error"
        step["error"] = err
        step["output"] = analysis

    step["completed_at"] = _now_iso()
    await _emit_step(run_id, steps, step, job_id=job_id, progress=0.82)
    return {"analysis": analysis, "steps": steps}


async def _compile_report_node(state: ResearchState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    cancel_event: asyncio.Event = runtime["cancel_event"]
    job_id: Optional[str] = runtime.get("job_id")
    run_id = state["run_id"]
    steps = list(state.get("steps") or [])
    sources = list(state.get("sources") or [])

    if cancel_event.is_set():
        return {"cancelled": True, "steps": steps}

    step: dict[str, Any] = {
        "id": "compile_report",
        "agent": "Writer",
        "role": "writer",
        "title": "Writing cited research report",
        "status": "running",
        "thought": "Drafting structured long-form Markdown report with inline citations...",
        "output": "",
        "started_at": _now_iso(),
        "completed_at": None,
        "error": "",
    }
    await _emit_step(run_id, steps, step, sources=sources, job_id=job_id, progress=0.88)

    refs_list = "\n".join(f"[{s['id']}] {s['title']} — {s['url']}" for s in sources) or "(No live web sources retrieved)"
    excerpts = "\n\n".join(
        f"[{r['id']}] {r['title']}: {r['text'][:900]}" for r in (state.get("page_contents") or [])[:12]
    )

    prompt = (
        f"Topic:\n{state['query']}\n\n"
        f"Research Depth: {state.get('depth', 'standard')}\n\n"
        f"Analyst Verification Brief:\n{state.get('analysis', '')}\n\n"
        f"Source Excerpts:\n{excerpts[:14000]}\n\n"
        f"Available References:\n{refs_list}\n\n"
        "Write the complete Markdown research report now."
    )

    parser = ThinkTagParser()
    report_parts: list[str] = []
    error_msg = ""

    try:
        factory = get_session_factory()
        async with factory() as db:
            async for chunk in stream_chat_completion(
                db,
                model_id=state["model_id"],
                messages=[
                    {"role": "system", "content": RESEARCH_WRITER_PROMPT},
                    {"role": "user", "content": prompt},
                ],
                temperature=0.4,
                max_tokens=4000,
                thinking_effort="medium",
            ):
                if cancel_event.is_set():
                    break
                ctype = chunk.get("type")
                if ctype == "token":
                    raw_delta = str(chunk.get("delta") or "")
                    for kind, text in parser.feed(raw_delta):
                        if kind == "token" and text:
                            report_parts.append(text)
                            await event_bus.publish(f"research:{run_id}", "report_delta", {"delta": text})
        for kind, text in parser.flush():
            if kind == "token" and text:
                report_parts.append(text)
                await event_bus.publish(f"research:{run_id}", "report_delta", {"delta": text})
    except Exception as exc:
        error_msg = str(exc)[:300]
        logger.exception("Research report streaming failed for %s: %s", run_id, exc)

    final_output = "".join(report_parts).strip()
    if not final_output and sources:
        final_output = f"# Research Summary: {state['query']}\n\n{state.get('analysis', '')}\n\n## References\n\n{refs_list}"

    step["status"] = "cancelled" if cancel_event.is_set() else ("done" if final_output else "error")
    step["error"] = error_msg
    step["output"] = f"Report complete ({len(final_output)} chars, {len(sources)} sources)."
    step["completed_at"] = _now_iso()
    await _emit_step(run_id, steps, step, sources=sources, job_id=job_id, progress=0.98)

    return {
        "final_output": final_output,
        "steps": steps,
        "cancelled": cancel_event.is_set(),
        "error": error_msg,
    }


_RESEARCH_GRAPH: Any = None


def get_research_graph() -> Any:
    global _RESEARCH_GRAPH
    if _RESEARCH_GRAPH is None:
        builder = StateGraph(ResearchState)
        builder.add_node("plan", _plan_node)
        builder.add_node("search", _search_node)
        builder.add_node("read_pages", _read_pages_node)
        builder.add_node("analyze", _analyze_node)
        builder.add_node("compile_report", _compile_report_node)

        builder.add_edge(START, "plan")
        builder.add_edge("plan", "search")
        builder.add_edge("search", "read_pages")
        builder.add_edge("read_pages", "analyze")
        builder.add_edge("analyze", "compile_report")
        builder.add_edge("compile_report", END)
        _RESEARCH_GRAPH = builder.compile()
    return _RESEARCH_GRAPH


async def execute_research_run(
    *,
    run_id: str,
    query: str,
    depth: str = "standard",
    model_id: str = "auto",
    job_id: Optional[str] = None,
) -> dict[str, Any]:
    """Execute a Deep Research run end-to-end, persisting steps/sources and publishing SSE events."""
    reg_key = f"research:{run_id}"
    cancel_event = stream_registry.register(reg_key)
    norm_depth = depth if depth in _DEPTH_CONFIG else "standard"

    await _persist_research(run_id, status="running", job_id=job_id, progress=0.05, status_message="Starting deep research...")
    await event_bus.publish(reg_key, "status", {"run_id": run_id, "status": "running"})

    initial_state: ResearchState = {
        "run_id": run_id,
        "query": query,
        "depth": norm_depth,
        "model_id": model_id or "auto",
        "steps": [],
        "sources": [],
        "cancelled": False,
        "error": "",
    }

    try:
        graph = get_research_graph()
        config: RunnableConfig = {
            "configurable": {
                "runtime": {
                    "cancel_event": cancel_event,
                    "job_id": job_id,
                }
            }
        }
        result = dict(await graph.ainvoke(initial_state, config=config))
        if result.get("cancelled") or cancel_event.is_set():
            await _persist_research(
                run_id,
                status="cancelled",
                steps=result.get("steps"),
                sources=result.get("sources"),
                final_output=result.get("final_output") or "",
                completed=True,
                job_id=job_id,
                progress=1.0,
                status_message="Cancelled",
            )
            await event_bus.publish(reg_key, "done", {"run_id": run_id, "status": "cancelled"})
            return {"status": "cancelled", "final_output": "", "sources": result.get("sources") or []}

        final_out = result.get("final_output") or ""
        err = result.get("error") or ""
        final_status = "completed" if final_out else "failed"
        await _persist_research(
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
        logger.exception("Research run %s failed: %s", run_id, exc)
        err = str(exc)[:400]
        await _persist_research(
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
