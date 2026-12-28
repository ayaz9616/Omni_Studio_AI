from __future__ import annotations

import base64
import importlib.util
import json
import logging
import re
from pathlib import Path
from typing import Any

from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.db.models import BackgroundJob
from app.providers.registry import complete_text
from app.services.sandbox.repo_agent import request_and_wait_approval

logger = logging.getLogger(__name__)

INSTALL_CMD = "pip install playwright && playwright install chromium"


def check_playwright_status() -> dict[str, Any]:
    pkg_installed = importlib.util.find_spec("playwright") is not None
    if not pkg_installed:
        return {
            "available": False,
            "package_installed": False,
            "chromium_installed": False,
            "install_command": INSTALL_CMD,
            "message": f"Playwright is not installed. Run: {INSTALL_CMD}",
        }

    chromium_found = False
    try:
        from playwright._impl._driver import compute_driver_executable  # type: ignore[import-untyped]
        import os

        local_appdata = os.environ.get("LOCALAPPDATA", "")
        home = Path.home()
        candidates = [
            home / ".cache" / "ms-playwright",
            Path(local_appdata) / "ms-playwright" if local_appdata else None,
        ]
        for base in candidates:
            if base and base.exists():
                if any(base.glob("chromium-*")):
                    chromium_found = True
                    break
        _ = compute_driver_executable
    except Exception:
        chromium_found = False

    if not chromium_found:
        return {
            "available": False,
            "package_installed": True,
            "chromium_installed": False,
            "install_command": "playwright install chromium",
            "message": "Playwright package is installed, but Chromium browser binaries were not detected. Run: playwright install chromium",
        }

    return {
        "available": True,
        "package_installed": True,
        "chromium_installed": True,
        "install_command": INSTALL_CMD,
        "message": "Playwright and Chromium are ready.",
    }


def _extract_json_object(raw: str) -> dict[str, Any]:
    text = raw.strip()
    fence = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.DOTALL)
    if fence:
        text = fence.group(1)
    else:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            text = text[start : end + 1]
    parsed = json.loads(text)
    if not isinstance(parsed, dict):
        raise ValueError("Expected JSON object from model.")
    return parsed


def _serialize_job(job: BackgroundJob) -> dict[str, Any]:
    result = job.result_json or {}
    return {
        "id": job.id,
        "url": result.get("url", ""),
        "goal": result.get("goal", job.title),
        "model_id": result.get("model_id", ""),
        "status": job.status,
        "steps": result.get("steps", []),
        "summary": result.get("summary", ""),
        "error": job.error,
        "created_at": job.created_at.isoformat(),
        "updated_at": job.updated_at.isoformat(),
    }


async def list_browser_runs(db: AsyncSession, user_id: str, limit: int = 30) -> list[dict[str, Any]]:
    res = await db.execute(
        select(BackgroundJob)
        .where(BackgroundJob.user_id == user_id, BackgroundJob.job_type == "browser")
        .order_by(desc(BackgroundJob.created_at))
        .limit(limit)
    )
    return [_serialize_job(j) for j in res.scalars().all()]


async def get_browser_run(db: AsyncSession, user_id: str, run_id: str) -> dict[str, Any] | None:
    res = await db.execute(
        select(BackgroundJob).where(
            BackgroundJob.id == run_id,
            BackgroundJob.user_id == user_id,
            BackgroundJob.job_type == "browser",
        )
    )
    job = res.scalar_one_or_none()
    return _serialize_job(job) if job else None


_EXTRACT_ELEMENTS_JS = """
() => {
  const nodes = Array.from(document.querySelectorAll('a[href], button, input, select, textarea, [role="button"]'));
  const items = [];
  for (let i = 0; i < nodes.length && items.length < 60; i++) {
    const el = nodes[i];
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const tag = el.tagName.toLowerCase();
    let selector = '';
    if (el.id) {
      selector = '#' + CSS.escape(el.id);
    } else if (el.getAttribute('name')) {
      selector = `${tag}[name="${el.getAttribute('name').replace(/"/g, '\\"')}"]`;
    } else if (el.getAttribute('aria-label')) {
      selector = `${tag}[aria-label="${el.getAttribute('aria-label').replace(/"/g, '\\"')}"]`;
    } else if (el.getAttribute('data-testid')) {
      selector = `[data-testid="${el.getAttribute('data-testid').replace(/"/g, '\\"')}"]`;
    } else {
      const idx = i;
      el.setAttribute('data-omni-idx', String(idx));
      selector = `[data-omni-idx="${idx}"]`;
    }
    items.push({
      tag,
      type: el.getAttribute('type') || '',
      text: (el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').trim().slice(0, 80),
      href: el.getAttribute('href') || '',
      selector
    });
  }
  return {
    title: document.title,
    url: location.href,
    textSnippet: (document.body ? document.body.innerText : '').slice(0, 2000),
    elements: items
  };
}
"""


async def run_browser_agent(
    db: AsyncSession,
    user_id: str,
    url: str,
    goal: str,
    model_id: str | None = None,
    max_steps: int = 8,
) -> dict[str, Any]:
    if not (url.startswith("http://") or url.startswith("https://")):
        raise ValueError("Browser agent URL must start with http:// or https://")

    status_info = check_playwright_status()
    if not status_info["available"]:
        raise RuntimeError(status_info["message"])

    settings = get_settings()
    chosen_model = model_id or settings.default_chat_model
    capped_steps = max(1, min(int(max_steps or 8), 15))

    job = BackgroundJob(
        user_id=user_id,
        job_type="browser",
        title=goal[:240],
        status="running",
        progress=0.0,
        status_message=f"Opening {url}",
        result_json={"url": url, "goal": goal, "model_id": chosen_model, "steps": [], "summary": ""},
    )
    db.add(job)
    await db.commit()
    await db.refresh(job)

    steps: list[dict[str, Any]] = []
    history_lines: list[str] = []
    summary = ""

    from playwright.async_api import async_playwright  # type: ignore[import-not-found]

    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch(headless=settings.playwright_headless)
            context = await browser.new_context(viewport={"width": 1280, "height": 720})
            page = await context.new_page()
            await page.goto(url, wait_until="domcontentloaded", timeout=30_000)
            await page.wait_for_timeout(800)

            for step_num in range(1, capped_steps + 1):
                snapshot = await page.evaluate(_EXTRACT_ELEMENTS_JS)
                shot_bytes = await page.screenshot(type="png", full_page=False)
                shot_b64 = base64.b64encode(shot_bytes).decode("ascii")

                prompt = (
                    f"Goal: {goal}\n"
                    f"Step: {step_num}/{capped_steps}\n"
                    f"Current URL: {snapshot.get('url')}\n"
                    f"Page title: {snapshot.get('title')}\n"
                    f"Previous actions: {json.dumps(history_lines[-6:])}\n"
                    f"Visible text snippet:\n{snapshot.get('textSnippet', '')[:1500]}\n\n"
                    f"Interactive elements:\n{json.dumps(snapshot.get('elements', [])[:45], ensure_ascii=False)}\n\n"
                    "Return ONLY a JSON object with keys:\n"
                    '{"thought": "brief reasoning", "action": "click|type|scroll|navigate|submit|done", '
                    '"selector": "css selector when applicable", "text": "text for type", "url": "url for navigate", '
                    '"direction": "down|up for scroll", "summary": "final answer if action is done"}'
                )
                sys_prompt = (
                    "You are an autonomous browser agent. Choose exactly one next action per turn as valid JSON. "
                    "Use 'submit' whenever submitting a form, purchasing, sending, or committing data. Use 'done' once the goal is achieved."
                )
                raw_reply = await complete_text(db, chosen_model, prompt, system=sys_prompt, temperature=0.2)
                try:
                    decision = _extract_json_object(raw_reply)
                except Exception:
                    decision = {"thought": raw_reply[:300], "action": "done", "summary": raw_reply[:1000]}

                action = str(decision.get("action", "done")).lower().strip()
                selector = str(decision.get("selector", "")).strip()
                thought = str(decision.get("thought", "")).strip()
                text_val = str(decision.get("text", ""))
                nav_url = str(decision.get("url", "")).strip()
                direction = str(decision.get("direction", "down")).lower()
                step_error = ""
                approval_status = ""

                if action == "done":
                    summary = str(decision.get("summary") or thought or "Goal completed.")
                    steps.append(
                        {
                            "step": step_num,
                            "url": snapshot.get("url"),
                            "title": snapshot.get("title"),
                            "thought": thought,
                            "action": "done",
                            "selector": "",
                            "screenshot_base64": shot_b64,
                            "error": "",
                        }
                    )
                    break

                if action == "submit":
                    approval, dec = await request_and_wait_approval(
                        db=db,
                        user_id=user_id,
                        action_type="browser_submit",
                        title=f"Approve browser submit on {snapshot.get('url', '')[:80]}",
                        payload={
                            "url": snapshot.get("url"),
                            "selector": selector,
                            "goal": goal,
                            "thought": thought,
                        },
                    )
                    approval_status = dec.get("status", "rejected")
                    if approval_status != "approved":
                        step_error = dec.get("reason", "Submit rejected by user.")
                        steps.append(
                            {
                                "step": step_num,
                                "url": snapshot.get("url"),
                                "title": snapshot.get("title"),
                                "thought": thought,
                                "action": "submit",
                                "selector": selector,
                                "approval_id": approval.id,
                                "approval_status": approval_status,
                                "screenshot_base64": shot_b64,
                                "error": step_error,
                            }
                        )
                        summary = f"Stopped: submit action was {approval_status}."
                        break

                try:
                    if action in {"click", "submit"} and selector:
                        await page.locator(selector).first.click(timeout=8000)
                        await page.wait_for_timeout(900)
                    elif action == "type" and selector:
                        await page.locator(selector).first.fill(text_val, timeout=8000)
                        await page.wait_for_timeout(400)
                    elif action == "scroll":
                        delta = -600 if direction == "up" else 600
                        await page.evaluate(f"window.scrollBy(0, {delta})")
                        await page.wait_for_timeout(500)
                    elif action == "navigate" and nav_url.startswith(("http://", "https://")):
                        await page.goto(nav_url, wait_until="domcontentloaded", timeout=25_000)
                        await page.wait_for_timeout(700)
                    else:
                        step_error = f"Unsupported or incomplete action: {action}"
                except Exception as exc:
                    step_error = str(exc)[:300]

                history_lines.append(f"Step {step_num}: {action} selector={selector!r} text={text_val!r} err={step_error!r}")
                steps.append(
                    {
                        "step": step_num,
                        "url": snapshot.get("url"),
                        "title": snapshot.get("title"),
                        "thought": thought,
                        "action": action,
                        "selector": selector,
                        "approval_status": approval_status,
                        "screenshot_base64": shot_b64,
                        "error": step_error,
                    }
                )
                job.progress = step_num / capped_steps
                job.status_message = f"Step {step_num}/{capped_steps}: {action}"
                await db.commit()

            if not summary:
                final_text = await page.evaluate("() => (document.body ? document.body.innerText : '').slice(0, 1200)")
                summary = f"Completed {len(steps)} steps at {page.url}. Page excerpt: {final_text[:400]}"
            await browser.close()

        job.status = "completed"
        job.progress = 1.0
        job.status_message = "Completed"
        job.result_json = {
            "url": url,
            "goal": goal,
            "model_id": chosen_model,
            "steps": steps,
            "summary": summary,
        }
        await db.commit()
        await db.refresh(job)
        return _serialize_job(job)

    except Exception as exc:
        logger.exception("Browser agent run failed")
        job.status = "failed"
        job.error = str(exc)[:1000]
        job.status_message = "Failed"
        job.result_json = {
            "url": url,
            "goal": goal,
            "model_id": chosen_model,
            "steps": steps,
            "summary": summary or f"Failed: {exc}",
        }
        await db.commit()
        await db.refresh(job)
        raise
