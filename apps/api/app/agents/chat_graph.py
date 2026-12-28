from __future__ import annotations

import asyncio
import base64
import json
import logging
import mimetypes
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.prompts import (
    AUTO_TITLE_SYSTEM,
    FOLLOW_UPS_SYSTEM,
    build_chat_system_prompt,
)
from app.agents.thinking import ThinkTagParser, count_messages_tokens, count_tokens
from app.core.config import get_settings
from app.db.models import Artifact, ArtifactVersion, Assistant, Conversation, FileRecord, Message, Project, User
from app.db.session import get_session_factory
from app.providers.registry import complete_text, resolve_model, stream_chat_completion
from app.services.search.web_search import fetch_page_text, web_search

logger = logging.getLogger(__name__)

EmitFn = Callable[[str, dict[str, Any]], Awaitable[None]]

_MAX_TOOL_ROUNDS = 4
_MAX_IMAGE_BYTES = 8 * 1024 * 1024
_MAX_INLINE_DOC_CHARS = 6000
_BG_TASKS: set[asyncio.Task[Any]] = set()

_FENCE_RE = re.compile(
    r"(?:^|\n)(?P<preceding>[^\n]{0,140}\n)?```(?P<lang>[a-zA-Z0-9_+-]*)[ \t]*(?P<meta>[^\n]*)\n(?P<code>[\s\S]*?)```",
    re.MULTILINE,
)

_LANG_TO_KIND: dict[str, tuple[str, str]] = {
    "html": ("html", "html"),
    "htm": ("html", "html"),
    "svg": ("svg", "svg"),
    "mermaid": ("mermaid", "mermaid"),
    "jsx": ("react", "jsx"),
    "tsx": ("react", "tsx"),
    "react": ("react", "tsx"),
    "python": ("code", "python"),
    "py": ("code", "python"),
    "javascript": ("code", "javascript"),
    "js": ("code", "javascript"),
    "typescript": ("code", "typescript"),
    "ts": ("code", "typescript"),
    "sql": ("code", "sql"),
    "css": ("code", "css"),
    "json": ("code", "json"),
    "bash": ("code", "bash"),
    "sh": ("code", "bash"),
}

_PREVIEW_KINDS = {"html", "svg", "mermaid", "react"}


class ChatGraphState(TypedDict, total=False):
    stream_id: str
    conversation_id: str
    user_id: str
    user_message_id: str
    assistant_message_id: str
    user_text: str
    quoted_text: str
    model_id: str
    mode: str
    thinking_effort: str
    instruction_override: str
    attachment_ids: list[str]
    web_search_enabled: bool
    use_rag: bool
    use_mcp: bool
    use_memory: bool
    is_first_turn: bool
    temperature: float
    context_window_limit: int
    context_tokens_used: int
    llm_messages: list[dict[str, Any]]
    citations: list[dict[str, Any]]
    tool_calls_log: list[dict[str, Any]]
    openai_tools: list[dict[str, Any]]
    mcp_tool_map: dict[str, dict[str, Any]]
    content: str
    thought_process: str
    usage: dict[str, Any]
    follow_ups: list[str]
    artifacts: list[dict[str, Any]]
    new_title: str
    cancelled: bool
    error: str


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def build_branch_messages(all_messages: list[Message], leaf_id: Optional[str]) -> list[Message]:
    """Walk parent_id links from leaf_id to root with cycle protection."""
    if not all_messages or not leaf_id:
        return []
    by_id = {m.id: m for m in all_messages}
    chain: list[Message] = []
    visited: set[str] = set()
    curr = by_id.get(leaf_id)
    while curr is not None and curr.id not in visited:
        visited.add(curr.id)
        chain.append(curr)
        curr = by_id.get(curr.parent_id) if curr.parent_id else None
    chain.reverse()
    return chain


def serialize_message(msg: Message) -> dict[str, Any]:
    return {
        "id": msg.id,
        "conversation_id": msg.conversation_id,
        "parent_id": msg.parent_id,
        "role": msg.role,
        "content": msg.content,
        "thought_process": msg.thought_process,
        "model_id": msg.model_id,
        "quoted_text": msg.quoted_text,
        "attachments": msg.attachments or [],
        "citations": msg.citations or [],
        "tool_calls": msg.tool_calls or [],
        "follow_ups": msg.follow_ups or [],
        "metadata_json": msg.metadata_json or {},
        "token_count": msg.token_count,
        "feedback": msg.feedback,
        "feedback_note": msg.feedback_note,
        "created_at": msg.created_at.isoformat() if msg.created_at else utcnow().isoformat(),
    }


def serialize_conversation(conv: Conversation) -> dict[str, Any]:
    return {
        "id": conv.id,
        "user_id": conv.user_id,
        "project_id": conv.project_id,
        "assistant_id": conv.assistant_id,
        "title": conv.title,
        "summary": conv.summary,
        "model_id": conv.model_id,
        "mode": conv.mode,
        "thinking_effort": conv.thinking_effort,
        "active_leaf_id": conv.active_leaf_id,
        "is_pinned": conv.is_pinned,
        "is_archived": conv.is_archived,
        "is_temporary": conv.is_temporary,
        "context_tokens_used": conv.context_tokens_used,
        "context_window_limit": conv.context_window_limit,
        "created_at": conv.created_at.isoformat() if conv.created_at else utcnow().isoformat(),
        "updated_at": conv.updated_at.isoformat() if conv.updated_at else utcnow().isoformat(),
    }


def serialize_artifact(art: Artifact) -> dict[str, Any]:
    return {
        "id": art.id,
        "user_id": art.user_id,
        "conversation_id": art.conversation_id,
        "title": art.title,
        "kind": art.kind,
        "language": art.language,
        "current_content": art.current_content,
        "current_version": art.current_version,
        "metadata_json": art.metadata_json or {},
        "created_at": art.created_at.isoformat() if art.created_at else utcnow().isoformat(),
        "updated_at": art.updated_at.isoformat() if art.updated_at else utcnow().isoformat(),
    }


def _infer_artifact_title(kind: str, language: str, code: str, preceding: str, meta: str) -> str:
    # Check fence meta for title="..." or filename
    meta_match = re.search(r'(?:title|file|filename)=["\']?([^"\'\n]+)["\']?', meta or "", re.IGNORECASE)
    if meta_match:
        return meta_match.group(1).strip()[:120]

    # Check HTML <title>
    if kind == "html":
        t_match = re.search(r"<title[^>]*>([^<]{2,100})</title>", code, re.IGNORECASE)
        if t_match:
            return re.sub(r"\s+", " ", t_match.group(1)).strip()[:120]

    # Check preceding markdown heading / bold title line
    if preceding:
        clean_prev = re.sub(r"^[#*\s`>-]+|[:*\s`]+$", "", preceding).strip()
        if 3 <= len(clean_prev) <= 90 and not clean_prev.lower().startswith(("here", "below", "this", "sure", "certainly")):
            return clean_prev

    # Check first line comment in code
    first_line = (code.splitlines()[0] if code.splitlines() else "").strip()
    for prefix in ("//", "#", "<!--", "/*"):
        if first_line.startswith(prefix):
            cleaned = first_line[len(prefix) :].replace("-->", "").replace("*/", "").strip()
            if 3 <= len(cleaned) <= 80:
                return cleaned

    return f"Generated {kind.capitalize()} ({language})"


def extract_canvas_artifacts(markdown: str) -> list[dict[str, str]]:
    """Detect substantial renderable HTML/SVG/Mermaid/React/code blocks for Canvas preview."""
    if not markdown or "```" not in markdown:
        return []
    found: list[dict[str, str]] = []
    seen_hashes: set[int] = set()
    for match in _FENCE_RE.finditer(markdown):
        raw_lang = (match.group("lang") or "").strip().lower()
        if raw_lang not in _LANG_TO_KIND:
            continue
        kind, language = _LANG_TO_KIND[raw_lang]
        code = (match.group("code") or "").strip()
        if not code:
            continue
        line_count = len(code.splitlines())
        if kind in _PREVIEW_KINDS:
            if len(code) < 80 and line_count < 4:
                continue
        else:
            if line_count < 12 and len(code) < 350:
                continue

        digest = hash((kind, code[:200], len(code)))
        if digest in seen_hashes:
            continue
        seen_hashes.add(digest)

        title = _infer_artifact_title(
            kind=kind,
            language=language,
            code=code,
            preceding=match.group("preceding") or "",
            meta=match.group("meta") or "",
        )
        found.append({
            "title": title,
            "kind": kind,
            "language": language,
            "content": code,
        })
        if len(found) >= 4:
            break
    return found


def _json_extract_list(text: str, key: str) -> list[str]:
    if not text:
        return []
    cleaned = text.strip()
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", cleaned, flags=re.IGNORECASE | re.DOTALL).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(cleaned[start : end + 1])
            vals = obj.get(key)
            if isinstance(vals, list):
                return [str(v).strip() for v in vals if str(v).strip()]
        except Exception:
            pass
    start_b = cleaned.find("[")
    end_b = cleaned.rfind("]")
    if start_b != -1 and end_b > start_b:
        try:
            vals = json.loads(cleaned[start_b : end_b + 1])
            if isinstance(vals, list):
                return [str(v).strip() for v in vals if str(v).strip()]
        except Exception:
            pass
    return []


def _encode_image_data_url(file_rec: FileRecord) -> Optional[str]:
    path = Path(file_rec.storage_path)
    if not path.exists() or not path.is_file():
        return None
    try:
        if path.stat().st_size > _MAX_IMAGE_BYTES:
            return None
        data = path.read_bytes()
        mime = file_rec.mime_type or mimetypes.guess_type(file_rec.filename)[0] or "image/png"
        if not mime.startswith("image/"):
            mime = "image/png"
        b64 = base64.b64encode(data).decode("ascii")
        return f"data:{mime};base64,{b64}"
    except Exception as exc:
        logger.warning("Failed to encode image attachment %s: %s", file_rec.id, exc)
        return None


def _build_builtin_tools(web_search_enabled: bool) -> list[dict[str, Any]]:
    if not web_search_enabled:
        return []
    return [
        {
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "Search the live web for up-to-date information, documentation, news, or facts.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Targeted web search query"},
                        "max_results": {"type": "integer", "description": "Number of results (1-8)", "default": 5},
                    },
                    "required": ["query"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "fetch_url",
                "description": "Fetch and extract clean readable text from a public HTTP/HTTPS web page.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": {"type": "string", "description": "Public HTTP or HTTPS URL to fetch"},
                    },
                    "required": ["url"],
                },
            },
        },
    ]


def _normalize_mcp_tools(raw_tools: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    openai_tools: list[dict[str, Any]] = []
    tool_map: dict[str, dict[str, Any]] = {}
    for entry in raw_tools or []:
        if not isinstance(entry, dict):
            continue
        raw_name = str(entry.get("tool_name") or entry.get("name") or "").strip()
        qname = str(entry.get("qualified_name") or "").strip()
        server_id = str(entry.get("server_id") or "").strip()
        if not raw_name and not qname:
            continue
        safe_name = re.sub(
            r"[^a-zA-Z0-9_-]",
            "_",
            qname or (f"mcp_{server_id[:8]}_{raw_name}" if server_id else f"mcp_{raw_name}"),
        )[:64]
        if safe_name in tool_map:
            continue
        existing_openai = entry.get("openai_tool")
        if isinstance(existing_openai, dict) and isinstance(existing_openai.get("function"), dict):
            fn_def = dict(existing_openai["function"])
            fn_def["name"] = safe_name
            openai_tools.append({"type": "function", "function": fn_def})
        else:
            schema = entry.get("input_schema") or entry.get("inputSchema") or entry.get("parameters") or {"type": "object", "properties": {}}
            if not isinstance(schema, dict):
                schema = {"type": "object", "properties": {}}
            openai_tools.append({
                "type": "function",
                "function": {
                    "name": safe_name,
                    "description": str(entry.get("description") or f"MCP tool {raw_name or qname}")[:500],
                    "parameters": schema,
                },
            })
        tool_map[safe_name] = {
            "qualified_name": qname or safe_name,
            "server_id": server_id,
            "name": raw_name or qname,
            "server_name": str(entry.get("server_name") or ""),
        }
    return openai_tools, tool_map


def _safe_memory_task(
    user_id: str,
    conversation_id: str,
    user_text: str,
    assistant_text: str,
    model_id: str,
) -> None:
    async def _runner() -> None:
        try:
            from app.services.memory.service import extract_memories_from_turn
        except ImportError:
            return
        try:
            factory = get_session_factory()
            async with factory() as bg_db:
                transcript = f"User: {user_text}\n\nAssistant: {assistant_text}"
                await extract_memories_from_turn(
                    bg_db,
                    user_id=user_id,
                    conversation_id=conversation_id,
                    transcript=transcript,
                    model_id=model_id,
                )
        except Exception as exc:
            logger.debug("Background memory extraction failed: %s", exc)

    task = asyncio.create_task(_runner())
    _BG_TASKS.add(task)
    task.add_done_callback(_BG_TASKS.discard)


async def _prepare_context_node(state: ChatGraphState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    db: AsyncSession = runtime["db"]
    emit: EmitFn = runtime["emit"]
    cancel_event: asyncio.Event = runtime["cancel_event"]

    conv = await db.get(Conversation, state["conversation_id"])
    user = await db.get(User, state["user_id"])
    user_msg = await db.get(Message, state["user_message_id"])
    if not conv or not user or not user_msg:
        return {"error": "Conversation, user, or message not found"}

    project = await db.get(Project, conv.project_id) if conv.project_id else None
    assistant = await db.get(Assistant, conv.assistant_id) if conv.assistant_id else None

    model_id = state.get("model_id") or conv.model_id or get_settings().default_chat_model
    context_window_limit = 128000
    model_supports_vision = False
    model_supports_tools = True
    try:
        model_info = await resolve_model(db, model_id, user_id=user.id)
        if isinstance(model_info, dict):
            if model_info.get("context_window"):
                context_window_limit = int(model_info["context_window"])
            model_supports_vision = bool(model_info.get("supports_vision", False))
            model_supports_tools = bool(model_info.get("supports_tools", True))
        else:
            caps = getattr(model_info, "capabilities", None)
            if isinstance(caps, dict):
                if caps.get("context_window"):
                    context_window_limit = int(caps["context_window"])
                model_supports_vision = bool(caps.get("supports_vision", False))
                model_supports_tools = bool(caps.get("supports_tools", True))
    except Exception as exc:
        logger.debug("resolve_model fallback for %s: %s", model_id, exc)

    temperature = float(assistant.temperature) if assistant and assistant.temperature is not None else 0.7

    # Load full branch history up to user_msg.parent_id (exclude current user_msg and assistant placeholder)
    stmt = (
        select(Message)
        .where(Message.conversation_id == conv.id)
        .order_by(Message.created_at.asc())
    )
    all_messages = list((await db.execute(stmt)).scalars().all())
    prior_branch = build_branch_messages(all_messages, user_msg.parent_id)
    is_first_turn = len([m for m in prior_branch if m.role == "user"]) == 0

    user_text = state.get("user_text") or user_msg.content or ""
    quoted_text = state.get("quoted_text") or user_msg.quoted_text or ""
    attachment_ids = list(state.get("attachment_ids") or [])
    if not attachment_ids and user_msg.attachments:
        for att in user_msg.attachments:
            if isinstance(att, dict) and att.get("id"):
                attachment_ids.append(str(att["id"]))

    # 1. Memory recall
    memory_texts: list[str] = []
    if state.get("use_memory", True) and not conv.is_temporary and user.memory_enabled:
        try:
            from app.services.memory.service import recall_memories

            memories = await recall_memories(db, user.id, user_text, top_k=8)
            for m in memories or []:
                content = getattr(m, "content", None) or (m.get("content") if isinstance(m, dict) else "")
                if content:
                    memory_texts.append(str(content))
        except ImportError:
            pass
        except Exception as exc:
            logger.debug("Memory recall skipped: %s", exc)

    citations: list[dict[str, Any]] = []
    next_cid = 1

    # 2. RAG document retrieval (optional module from sibling agent)
    rag_chunks_ctx: list[dict[str, Any]] = []
    rag_file_ids: set[str] = set()
    if state.get("use_rag", True) and not cancel_event.is_set():
        scoped_file_ids: list[str] = list(attachment_ids)
        if assistant and assistant.file_ids:
            for fid in assistant.file_ids:
                if fid not in scoped_file_ids:
                    scoped_file_ids.append(fid)
        try:
            from app.services.documents.rag import retrieve_relevant_chunks

            raw_chunks = await retrieve_relevant_chunks(
                db,
                user_id=user.id,
                query=user_text,
                project_id=conv.project_id,
                file_ids=scoped_file_ids or None,
                top_k=6,
            )
            for ch in raw_chunks or []:
                if not isinstance(ch, dict):
                    continue
                cid = next_cid
                next_cid += 1
                fname = str(ch.get("filename") or "document")
                page = ch.get("page_number")
                content = str(ch.get("content") or "")
                if content.lstrip().startswith("Image file (") and any(fname.lower().endswith(ext) for ext in (".png", ".jpg", ".jpeg", ".webp", ".gif")):
                    continue
                fid = str(ch.get("file_id") or "")
                if fid:
                    rag_file_ids.add(fid)
                rag_chunks_ctx.append({
                    "citation_id": cid,
                    "file_id": fid,
                    "filename": fname,
                    "page_number": page,
                    "content": content,
                })
                cit = {
                    "id": cid,
                    "title": f"{fname}" + (f" (p.{page})" if page else ""),
                    "file_id": fid or None,
                    "filename": fname,
                    "page_number": page,
                    "snippet": content[:320],
                }
                citations.append(cit)
                await emit("citation", cit)
        except ImportError:
            pass
        except Exception as exc:
            logger.debug("RAG retrieval skipped: %s", exc)

    # 3. Live web search
    web_results_ctx: list[dict[str, Any]] = []
    if state.get("web_search_enabled") and not cancel_event.is_set():
        try:
            await emit("tool_call", {
                "id": "init-web-search",
                "name": "web_search",
                "status": "running",
                "args": {"query": user_text[:200]},
            })
            results = await web_search(user_text, max_results=6)
            for item in results:
                cid = next_cid
                next_cid += 1
                web_item = {
                    "citation_id": cid,
                    "title": item.get("title") or item.get("domain") or "Web result",
                    "url": item.get("url") or "",
                    "snippet": item.get("snippet") or "",
                }
                web_results_ctx.append(web_item)
                cit = {
                    "id": cid,
                    "title": web_item["title"],
                    "url": web_item["url"],
                    "snippet": web_item["snippet"][:320],
                }
                citations.append(cit)
                await emit("citation", cit)
            await emit("tool_call", {
                "id": "init-web-search",
                "name": "web_search",
                "status": "completed",
                "args": {"query": user_text[:200]},
                "result_preview": f"Found {len(results)} web sources",
            })
        except Exception as exc:
            logger.warning("Initial web search failed: %s", exc)
            await emit("tool_call", {
                "id": "init-web-search",
                "name": "web_search",
                "status": "error",
                "args": {"query": user_text[:200]},
                "result_preview": str(exc)[:200],
            })

    # 4. Load attachments (vision images + inline text fallback for non-RAG files)
    image_data_urls: list[dict[str, Any]] = []
    inline_doc_blocks: list[str] = []
    if attachment_ids:
        att_stmt = select(FileRecord).where(FileRecord.id.in_(attachment_ids), FileRecord.user_id == user.id)
        file_records = list((await db.execute(att_stmt)).scalars().all())
        for frec in file_records:
            is_image = frec.file_kind == "image" or (frec.mime_type or "").startswith("image/")
            if is_image:
                data_url = await asyncio.to_thread(_encode_image_data_url, frec)
                if data_url:
                    image_data_urls.append({
                        "type": "image_url",
                        "image_url": {"url": data_url},
                    })
            elif frec.id not in rag_file_ids and frec.extracted_text:
                excerpt = frec.extracted_text.strip()[:_MAX_INLINE_DOC_CHARS]
                inline_doc_blocks.append(f"### Attached File: {frec.filename}\n{excerpt}")

    # Auto-route image attachments to the configured vision model when the chosen model lacks vision
    if image_data_urls and not model_supports_vision:
        vision_fallback = get_settings().default_vision_model
        if vision_fallback and vision_fallback != model_id:
            await emit("thought", {"delta": f"Image detected — auto-routing from `{model_id}` to vision model `{vision_fallback}`.\n"})
            model_id = vision_fallback
            model_supports_vision = True
            model_supports_tools = False
            try:
                v_info = await resolve_model(db, model_id, user_id=user.id)
                v_caps = v_info if isinstance(v_info, dict) else getattr(v_info, "capabilities", {})
                if isinstance(v_caps, dict):
                    if v_caps.get("context_window"):
                        context_window_limit = int(v_caps["context_window"])
                    model_supports_tools = bool(v_caps.get("supports_tools", False))
            except Exception:
                pass

    # 5. Tools (built-in search + optional MCP tools; skipped if model doesn't support tools)
    openai_tools = _build_builtin_tools(bool(state.get("web_search_enabled"))) if model_supports_tools else []
    mcp_tool_map: dict[str, dict[str, Any]] = {}
    if model_supports_tools and state.get("use_mcp", True):
        try:
            from app.services.mcp_client.service import list_enabled_mcp_tools

            raw_mcp = await list_enabled_mcp_tools(db, user.id)
            mcp_defs, mcp_tool_map = _normalize_mcp_tools(raw_mcp or [])
            openai_tools.extend(mcp_defs)
        except ImportError:
            pass
        except Exception as exc:
            logger.debug("MCP tools listing skipped: %s", exc)

    # 6. Build system prompt + history messages within token budget
    system_prompt = build_chat_system_prompt(
        about_user=user.about_user or "",
        response_style=user.response_style or "",
        project_instructions=project.system_instructions if project else "",
        assistant_prompt=assistant.system_prompt if assistant else "",
        instruction_override=state.get("instruction_override") or "",
        thinking_effort=state.get("thinking_effort") or conv.thinking_effort or "medium",
        mode=state.get("mode") or conv.mode or "chat",
        memories=memory_texts,
        rag_chunks=rag_chunks_ctx,
        web_results=web_results_ctx,
        conversation_summary=conv.summary or "",
        has_tools=bool(openai_tools),
    )

    latest_parts_text: list[str] = []
    if quoted_text.strip():
        latest_parts_text.append(f"> Quoted context:\n> {quoted_text.strip().replace(chr(10), chr(10) + '> ')}")
    if inline_doc_blocks:
        latest_parts_text.append("\n\n".join(inline_doc_blocks))
    latest_parts_text.append(user_text)
    combined_user_text = "\n\n".join(latest_parts_text)

    if image_data_urls:
        latest_user_content: Any = [{"type": "text", "text": combined_user_text}] + image_data_urls
    else:
        latest_user_content = combined_user_text

    system_msg = {"role": "system", "content": system_prompt}
    latest_msg = {"role": "user", "content": latest_user_content}

    budget = max(4000, int(context_window_limit * 0.78))
    base_tokens = count_messages_tokens([system_msg, latest_msg])
    remaining = max(0, budget - base_tokens)

    history_msgs: list[dict[str, Any]] = []
    for m in reversed(prior_branch):
        if m.role not in ("user", "assistant", "system"):
            continue
        if not (m.content or "").strip():
            continue
        entry = {"role": m.role, "content": m.content}
        cost = count_messages_tokens([entry])
        if cost > remaining and history_msgs:
            break
        remaining = max(0, remaining - cost)
        history_msgs.append(entry)
    history_msgs.reverse()

    llm_messages = [system_msg] + history_msgs + [latest_msg]
    context_tokens_used = count_messages_tokens(llm_messages)

    await emit("meta", {
        "stream_id": state["stream_id"],
        "user_message": serialize_message(user_msg),
        "assistant_message_id": state["assistant_message_id"],
        "model_id": model_id,
        "context_tokens_used": context_tokens_used,
        "context_window_limit": context_window_limit,
    })

    return {
        "model_id": model_id,
        "temperature": temperature,
        "context_window_limit": context_window_limit,
        "context_tokens_used": context_tokens_used,
        "llm_messages": llm_messages,
        "citations": citations,
        "openai_tools": openai_tools,
        "mcp_tool_map": mcp_tool_map,
        "is_first_turn": is_first_turn,
        "tool_calls_log": [],
        "content": "",
        "thought_process": "",
    }


def _parse_tool_call_item(raw: dict[str, Any]) -> tuple[str, str, dict[str, Any]]:
    call_id = str(raw.get("id") or f"call_{uuid.uuid4().hex[:8]}")
    fn = raw.get("function") if isinstance(raw.get("function"), dict) else raw
    name = str(fn.get("name") or "")
    raw_args = fn.get("arguments")
    if isinstance(raw_args, dict):
        args = raw_args
    elif isinstance(raw_args, str) and raw_args.strip():
        try:
            parsed = json.loads(raw_args)
            args = parsed if isinstance(parsed, dict) else {"value": parsed}
        except Exception:
            args = {"raw": raw_args}
    else:
        args = {}
    return call_id, name, args


async def _execute_tool(
    db: AsyncSession,
    user_id: str,
    name: str,
    args: dict[str, Any],
    mcp_tool_map: dict[str, dict[str, Any]],
    citations: list[dict[str, Any]],
    emit: EmitFn,
) -> tuple[str, bool]:
    """Execute built-in or MCP tool and return `(result_text, ok)`."""
    if name == "web_search":
        q = str(args.get("query") or "").strip()
        max_res = max(1, min(int(args.get("max_results") or 5), 8))
        results = await web_search(q, max_results=max_res)
        if not results:
            return f"No web results found for: {q}", True
        lines: list[str] = []
        next_cid = max((int(c.get("id", 0)) for c in citations if str(c.get("id", "")).isdigit()), default=0) + 1
        for r in results:
            cid = next_cid
            next_cid += 1
            cit = {
                "id": cid,
                "title": r.get("title") or r.get("domain") or "Web result",
                "url": r.get("url") or "",
                "snippet": str(r.get("snippet") or "")[:320],
            }
            citations.append(cit)
            await emit("citation", cit)
            lines.append(f"[{cid}] {cit['title']} ({cit['url']})\n{cit['snippet']}")
        return "\n\n".join(lines), True

    if name == "fetch_url":
        url = str(args.get("url") or "").strip()
        page = await fetch_page_text(url, max_chars=6000)
        if not page.get("ok"):
            return f"Failed to fetch {url}: {page.get('error') or 'unavailable'}", False
        return f"Title: {page.get('title')}\nURL: {page.get('url')}\n\n{page.get('text')}", True

    if name in mcp_tool_map:
        meta = mcp_tool_map[name]
        try:
            from app.services.mcp_client.service import execute_mcp_tool

            res = await execute_mcp_tool(db, user_id, meta["qualified_name"], args)
            if isinstance(res, str):
                return res[:8000], True
            if isinstance(res, dict):
                ok = bool(res.get("ok", not res.get("is_error", False)))
                text = res.get("text")
                if isinstance(text, str) and text:
                    return text[:8000], ok
                return json.dumps(res, default=str, ensure_ascii=False)[:8000], ok
            return json.dumps(res, default=str, ensure_ascii=False)[:8000], True
        except ImportError:
            return "MCP client service unavailable.", False
        except Exception as exc:
            return f"MCP tool {meta['name']} failed: {exc}", False

    return f"Unknown tool: {name}", False


async def _generate_node(state: ChatGraphState, config: RunnableConfig) -> dict[str, Any]:
    if state.get("error"):
        return {}
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    db: AsyncSession = runtime["db"]
    emit: EmitFn = runtime["emit"]
    cancel_event: asyncio.Event = runtime["cancel_event"]

    model_id = state["model_id"]
    temperature = float(state.get("temperature", 0.7))
    thinking_effort = state.get("thinking_effort", "medium")
    messages = list(state.get("llm_messages") or [])
    openai_tools = list(state.get("openai_tools") or [])
    mcp_tool_map = dict(state.get("mcp_tool_map") or {})
    citations = list(state.get("citations") or [])
    tool_calls_log = list(state.get("tool_calls_log") or [])

    content_parts: list[str] = []
    thought_parts: list[str] = []
    usage: dict[str, Any] = {}
    cancelled = False
    error_msg = ""
    tools_active = bool(openai_tools)

    for round_idx in range(_MAX_TOOL_ROUNDS + 1):
        if cancel_event.is_set():
            cancelled = True
            break

        parser = ThinkTagParser()
        round_tool_calls: list[dict[str, Any]] = []
        round_text_parts: list[str] = []
        retry_without_tools = False

        try:
            async for chunk in stream_chat_completion(
                db,
                model_id=model_id,
                messages=messages,
                temperature=temperature,
                max_tokens=None,
                tools=openai_tools if (tools_active and round_idx < _MAX_TOOL_ROUNDS) else None,
                thinking_effort=thinking_effort,
                user_id=state["user_id"],
            ):
                if cancel_event.is_set():
                    cancelled = True
                    break
                ctype = chunk.get("type")
                if ctype == "thought":
                    delta = str(chunk.get("delta") or "")
                    if delta:
                        thought_parts.append(delta)
                        await emit("thought", {"delta": delta})
                elif ctype == "token":
                    raw_delta = str(chunk.get("delta") or "")
                    if raw_delta:
                        for kind, text in parser.feed(raw_delta):
                            if kind == "thought":
                                thought_parts.append(text)
                                await emit("thought", {"delta": text})
                            else:
                                content_parts.append(text)
                                round_text_parts.append(text)
                                await emit("token", {"delta": text})
                elif ctype == "tool_calls":
                    tcs = chunk.get("tool_calls") or []
                    if isinstance(tcs, list):
                        round_tool_calls.extend(tcs)
                elif ctype == "usage":
                    if isinstance(chunk.get("usage"), dict):
                        usage = dict(chunk["usage"])
        except Exception as exc:
            err_str = str(exc).strip()
            err_lower = err_str.lower()
            fallback_vision = get_settings().default_vision_model
            has_img_payload = any(isinstance(m.get("content"), list) for m in messages if m.get("role") == "user")
            if tools_active and round_idx == 0 and not content_parts and ("tool" in err_lower or "400" in err_lower):
                logger.info("Model %s rejected tools (%s); retrying without tools", model_id, err_str[:160])
                tools_active = False
                retry_without_tools = True
            elif (
                has_img_payload
                and fallback_vision
                and model_id != fallback_vision
                and round_idx == 0
                and not content_parts
                and ("vision" in err_lower or "422" in err_lower or "timeout" in type(exc).__name__.lower())
            ):
                logger.info("Model %s failed on image (%s); retrying with vision model %s", model_id, type(exc).__name__, fallback_vision)
                await emit("thought", {"delta": f"Model `{model_id}` cannot process images here — retrying with `{fallback_vision}`.\n"})
                model_id = fallback_vision
                tools_active = False
                retry_without_tools = True
            else:
                detail = err_str[:320] if err_str else f"{model_id} did not respond in time ({type(exc).__name__}). Try switching models or retrying."
                logger.warning("Generation error on model %s (%s): %s", model_id, type(exc).__name__, detail)
                error_msg = detail

        for kind, text in parser.flush():
            if kind == "thought":
                thought_parts.append(text)
                await emit("thought", {"delta": text})
            else:
                content_parts.append(text)
                round_text_parts.append(text)
                await emit("token", {"delta": text})

        if retry_without_tools:
            continue

        if cancelled or error_msg:
            break

        if not round_tool_calls or round_idx >= _MAX_TOOL_ROUNDS:
            break

        # Execute requested tool calls and continue generation loop
        normalized_assistant_tcs: list[dict[str, Any]] = []
        tool_result_msgs: list[dict[str, Any]] = []

        for raw_tc in round_tool_calls:
            if cancel_event.is_set():
                cancelled = True
                break
            call_id, name, args = _parse_tool_call_item(raw_tc)
            if not name:
                continue
            normalized_assistant_tcs.append({
                "id": call_id,
                "type": "function",
                "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)},
            })
            display_name = mcp_tool_map[name]["name"] if name in mcp_tool_map else name
            await emit("tool_call", {
                "id": call_id,
                "name": display_name,
                "status": "running",
                "args": args,
            })
            result_text, ok = await _execute_tool(
                db=db,
                user_id=state["user_id"],
                name=name,
                args=args,
                mcp_tool_map=mcp_tool_map,
                citations=citations,
                emit=emit,
            )
            preview = result_text[:280]
            status = "completed" if ok else "error"
            await emit("tool_call", {
                "id": call_id,
                "name": display_name,
                "status": status,
                "args": args,
                "result_preview": preview,
            })
            tool_calls_log.append({
                "id": call_id,
                "name": display_name,
                "args": args,
                "status": status,
                "result_preview": preview,
            })
            tool_result_msgs.append({
                "role": "tool",
                "tool_call_id": call_id,
                "content": result_text,
            })

        if cancelled or not normalized_assistant_tcs:
            break

        messages.append({
            "role": "assistant",
            "content": "".join(round_text_parts) or None,
            "tool_calls": normalized_assistant_tcs,
        })
        messages.extend(tool_result_msgs)

    return {
        "content": "".join(content_parts),
        "thought_process": "".join(thought_parts).strip(),
        "citations": citations,
        "tool_calls_log": tool_calls_log,
        "usage": usage,
        "cancelled": cancelled,
        "error": error_msg,
    }


async def _postprocess_node(state: ChatGraphState, config: RunnableConfig) -> dict[str, Any]:
    runtime: dict[str, Any] = (config.get("configurable") or {})["runtime"]
    db: AsyncSession = runtime["db"]
    emit: EmitFn = runtime["emit"]

    conv = await db.get(Conversation, state["conversation_id"])
    assistant_msg = await db.get(Message, state["assistant_message_id"])
    user = await db.get(User, state["user_id"])
    if not conv or not assistant_msg:
        return {}

    content = state.get("content") or ""
    thought_process = state.get("thought_process") or ""
    citations = list(state.get("citations") or [])
    tool_calls_log = list(state.get("tool_calls_log") or [])
    cancelled = bool(state.get("cancelled"))
    error_msg = state.get("error") or ""

    if error_msg and not content:
        await emit("error", {"message": error_msg})

    # 1. Auto-detect and persist Canvas artifacts
    created_artifacts: list[dict[str, Any]] = []
    if content and not error_msg:
        detected = extract_canvas_artifacts(content)
        for item in detected:
            try:
                art = Artifact(
                    user_id=state["user_id"],
                    conversation_id=conv.id,
                    title=item["title"],
                    kind=item["kind"],
                    language=item["language"],
                    current_content=item["content"],
                    current_version=1,
                    metadata_json={"auto_detected": True, "message_id": assistant_msg.id},
                )
                db.add(art)
                await db.flush()
                ver = ArtifactVersion(
                    artifact_id=art.id,
                    version=1,
                    content=item["content"],
                    note="Auto-generated from chat response",
                )
                db.add(ver)
                await db.flush()
                ser = serialize_artifact(art)
                created_artifacts.append(ser)
                await emit("artifact", {"artifact": ser})
            except Exception as exc:
                logger.warning("Failed to persist auto-detected artifact: %s", exc)

    # 2. Follow-ups + auto-title using fast model concurrently
    fast_model = get_settings().default_fast_model or state["model_id"]
    follow_ups: list[str] = []
    new_title = conv.title

    if content and not cancelled and not error_msg:
        should_title = bool(state.get("is_first_turn")) and (not conv.title or conv.title.strip().lower() in ("new chat", "untitled"))

        async def _gen_follow_ups() -> list[str]:
            prompt = f"User: {state.get('user_text', '')[:600]}\n\nAssistant: {content[:1200]}"
            try:
                raw = await asyncio.wait_for(
                    complete_text(db, fast_model, prompt, system=FOLLOW_UPS_SYSTEM, temperature=0.5, max_tokens=200, user_id=state["user_id"]),
                    timeout=10.0,
                )
                items = _json_extract_list(raw, "suggestions")
                return [s[:80] for s in items[:3]]
            except Exception as exc:
                logger.debug("Follow-up generation skipped: %s", exc)
                return []

        async def _gen_title() -> str:
            if not should_title:
                return conv.title
            prompt = f"User: {state.get('user_text', '')[:500]}\n\nAssistant: {content[:500]}"
            try:
                raw = await asyncio.wait_for(
                    complete_text(db, fast_model, prompt, system=AUTO_TITLE_SYSTEM, temperature=0.3, max_tokens=40, user_id=state["user_id"]),
                    timeout=8.0,
                )
                title = raw.strip().strip('"\'`').splitlines()[0].strip()[:100]
                if title:
                    return title
            except Exception as exc:
                logger.debug("Auto-title generation skipped: %s", exc)
            fallback = re.sub(r"\s+", " ", (state.get("user_text") or "").strip())
            return (fallback[:54] + "...") if len(fallback) > 57 else (fallback or "New chat")

        follow_ups, new_title = await asyncio.gather(_gen_follow_ups(), _gen_title())
        if follow_ups:
            await emit("follow_ups", {"suggestions": follow_ups})

    # 3. Persist message & conversation updates
    usage = state.get("usage") or {}
    msg_tokens = int(usage.get("completion_tokens") or count_tokens(content))
    context_tokens_used = int(usage.get("total_tokens") or (state.get("context_tokens_used", 0) + msg_tokens))
    context_window_limit = int(state.get("context_window_limit") or conv.context_window_limit or 128000)

    assistant_msg.content = content
    assistant_msg.thought_process = thought_process
    assistant_msg.model_id = state.get("model_id") or conv.model_id
    assistant_msg.citations = citations
    assistant_msg.tool_calls = tool_calls_log
    assistant_msg.follow_ups = follow_ups
    assistant_msg.token_count = msg_tokens
    meta = dict(assistant_msg.metadata_json or {})
    if cancelled:
        meta["cancelled"] = True
    if error_msg:
        meta["error"] = error_msg
    if created_artifacts:
        meta["artifact_ids"] = [a["id"] for a in created_artifacts]
    assistant_msg.metadata_json = meta

    conv.active_leaf_id = assistant_msg.id
    conv.context_tokens_used = context_tokens_used
    conv.context_window_limit = context_window_limit
    if new_title and new_title != conv.title:
        conv.title = new_title
    conv.updated_at = utcnow()

    await db.commit()
    await db.refresh(assistant_msg)
    await db.refresh(conv)

    # 4. Schedule background memory extraction using a fresh DB session
    if (
        content
        and not cancelled
        and not error_msg
        and not conv.is_temporary
        and state.get("use_memory", True)
        and user is not None
        and user.memory_enabled
    ):
        _safe_memory_task(
            user_id=user.id,
            conversation_id=conv.id,
            user_text=state.get("user_text") or "",
            assistant_text=content,
            model_id=fast_model,
        )

    await emit("done", {
        "message": serialize_message(assistant_msg),
        "conversation": serialize_conversation(conv),
        "context_tokens_used": context_tokens_used,
        "context_window_limit": context_window_limit,
    })

    return {
        "follow_ups": follow_ups,
        "artifacts": created_artifacts,
        "new_title": conv.title,
        "context_tokens_used": context_tokens_used,
    }


_CHAT_GRAPH: Any = None


def get_chat_graph() -> Any:
    global _CHAT_GRAPH
    if _CHAT_GRAPH is None:
        builder = StateGraph(ChatGraphState)
        builder.add_node("prepare_context", _prepare_context_node)
        builder.add_node("generate", _generate_node)
        builder.add_node("postprocess", _postprocess_node)
        builder.add_edge(START, "prepare_context")
        builder.add_edge("prepare_context", "generate")
        builder.add_edge("generate", "postprocess")
        builder.add_edge("postprocess", END)
        _CHAT_GRAPH = builder.compile()
    return _CHAT_GRAPH


async def run_chat_graph(
    *,
    db: AsyncSession,
    initial_state: ChatGraphState,
    emit: EmitFn,
    cancel_event: asyncio.Event,
) -> ChatGraphState:
    graph = get_chat_graph()
    config: RunnableConfig = {
        "configurable": {
            "runtime": {
                "db": db,
                "emit": emit,
                "cancel_event": cancel_event,
            }
        }
    }
    result = await graph.ainvoke(initial_state, config=config)
    return dict(result)
