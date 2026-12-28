from __future__ import annotations

import asyncio
import json
import logging
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.chat_graph import (
    build_branch_messages,
    run_chat_graph,
)
from app.agents.prompts import COMPACTION_SYSTEM, PROMPT_ENHANCER_SYSTEM
from app.agents.thinking import count_messages_tokens, count_tokens, strip_think_tags
from app.api.deps import get_current_user
from app.core.config import get_settings
from app.core.events import sse_format, stream_registry
from app.db.models import Conversation, FileRecord, Message, User
from app.db.session import get_db, get_session_factory
from app.providers.registry import complete_text

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/chat", tags=["chat"])


class ChatStreamRequest(BaseModel):
    conversation_id: str
    content: str = Field(default="")
    parent_id: Optional[str] = None
    model_id: Optional[str] = None
    mode: Optional[str] = None
    thinking_effort: Optional[str] = None
    quoted_text: Optional[str] = None
    attachment_ids: list[str] = Field(default_factory=list)
    web_search: bool = False
    use_rag: bool = True
    use_mcp: bool = True
    use_memory: bool = True
    regenerate_from_message_id: Optional[str] = None
    instruction_override: Optional[str] = None
    stream_id: Optional[str] = None


class EnhancePromptRequest(BaseModel):
    prompt: str = Field(..., min_length=1)
    model_id: Optional[str] = None


def _parse_enhance_response(raw: str, fallback_prompt: str) -> tuple[str, list[str]]:
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", (raw or "").strip(), flags=re.IGNORECASE | re.DOTALL).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(cleaned[start : end + 1])
            enhanced = str(obj.get("enhanced_prompt") or "").strip() or fallback_prompt
            chips_raw = obj.get("chips") or []
            chips = [str(c).strip()[:40] for c in chips_raw if str(c).strip()][:4]
            return enhanced, chips
        except Exception:
            pass
    return (cleaned or fallback_prompt), ["Step-by-step", "Add examples", "Concise summary"]


@router.post("/stream")
async def chat_stream(
    body: ChatStreamRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> StreamingResponse:
    conv = await db.get(Conversation, body.conversation_id)
    if conv is None or conv.user_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversation not found")

    if not body.regenerate_from_message_id and not (body.content or "").strip() and not body.attachment_ids:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Message content cannot be empty")

    model_id = (body.model_id or conv.model_id or get_settings().default_chat_model).strip()
    mode = (body.mode or conv.mode or "chat").strip()
    thinking_effort = (body.thinking_effort or conv.thinking_effort or "medium").strip()

    user_msg: Optional[Message] = None
    attachment_ids = list(body.attachment_ids or [])

    if body.regenerate_from_message_id:
        target = await db.get(Message, body.regenerate_from_message_id)
        if target is None or target.conversation_id != conv.id:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Message to regenerate not found")
        if target.role == "assistant":
            if not target.parent_id:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Assistant message has no user parent")
            user_msg = await db.get(Message, target.parent_id)
            if user_msg is None or user_msg.conversation_id != conv.id:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Parent user message not found")
        elif target.role == "user":
            user_msg = target
        else:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Cannot regenerate from this message role")
        user_text = user_msg.content
        quoted_text = body.quoted_text if body.quoted_text is not None else (user_msg.quoted_text or "")
        if not attachment_ids and user_msg.attachments:
            attachment_ids = [str(a["id"]) for a in user_msg.attachments if isinstance(a, dict) and a.get("id")]
    else:
        # Honor explicit `"parent_id": null` when editing/forking root message!
        if "parent_id" in body.model_fields_set:
            resolved_parent_id = body.parent_id
        else:
            resolved_parent_id = conv.active_leaf_id

        if resolved_parent_id:
            parent_msg = await db.get(Message, resolved_parent_id)
            if parent_msg is None or parent_msg.conversation_id != conv.id:
                resolved_parent_id = None

        attachments_meta: list[dict[str, Any]] = []
        if attachment_ids:
            fstmt = select(FileRecord).where(FileRecord.id.in_(attachment_ids), FileRecord.user_id == current_user.id)
            frecs = list((await db.execute(fstmt)).scalars().all())
            for f in frecs:
                attachments_meta.append({
                    "id": f.id,
                    "filename": f.filename,
                    "mime_type": f.mime_type,
                    "file_kind": f.file_kind,
                    "size_bytes": f.size_bytes,
                })
            attachment_ids = [f.id for f in frecs]

        user_text = body.content.strip()
        quoted_text = (body.quoted_text or "").strip()
        user_msg = Message(
            conversation_id=conv.id,
            parent_id=resolved_parent_id,
            role="user",
            content=user_text,
            quoted_text=quoted_text or None,
            attachments=attachments_meta,
            token_count=count_tokens(user_text),
        )
        db.add(user_msg)
        await db.flush()

    assistant_msg = Message(
        conversation_id=conv.id,
        parent_id=user_msg.id,
        role="assistant",
        content="",
        model_id=model_id,
    )
    db.add(assistant_msg)
    await db.flush()

    # Keep conversation preferences synced when explicitly sent
    conv.active_leaf_id = assistant_msg.id
    if body.model_id:
        conv.model_id = model_id
    if body.mode:
        conv.mode = mode
    if body.thinking_effort:
        conv.thinking_effort = thinking_effort
    conv.updated_at = datetime.now(timezone.utc)

    await db.commit()
    await db.refresh(user_msg)
    await db.refresh(assistant_msg)

    stream_id = (body.stream_id or str(uuid.uuid4())).strip()
    cancel_event = stream_registry.register(stream_id)
    conv_id = conv.id
    user_id = current_user.id
    user_msg_id = user_msg.id
    assistant_msg_id = assistant_msg.id

    async def event_generator():
        queue: asyncio.Queue[Optional[tuple[str, dict[str, Any]]]] = asyncio.Queue()

        async def emit(event: str, data: dict[str, Any]) -> None:
            await queue.put((event, data))

        async def runner() -> None:
            factory = get_session_factory()
            try:
                async with factory() as stream_db:
                    await run_chat_graph(
                        db=stream_db,
                        initial_state={
                            "stream_id": stream_id,
                            "conversation_id": conv_id,
                            "user_id": user_id,
                            "user_message_id": user_msg_id,
                            "assistant_message_id": assistant_msg_id,
                            "user_text": user_text,
                            "quoted_text": quoted_text,
                            "model_id": model_id,
                            "mode": mode,
                            "thinking_effort": thinking_effort,
                            "instruction_override": (body.instruction_override or "").strip(),
                            "attachment_ids": attachment_ids,
                            "web_search_enabled": bool(body.web_search),
                            "use_rag": bool(body.use_rag),
                            "use_mcp": bool(body.use_mcp),
                            "use_memory": bool(body.use_memory),
                        },
                        emit=emit,
                        cancel_event=cancel_event,
                    )
            except asyncio.CancelledError:
                cancel_event.set()
            except Exception as exc:
                logger.exception("Chat stream %s failed: %s", stream_id, exc)
                await queue.put(("error", {"message": str(exc)[:400]}))
            finally:
                await queue.put(None)

        task = asyncio.create_task(runner())
        try:
            while True:
                item = await queue.get()
                if item is None:
                    break
                ev_name, ev_data = item
                yield sse_format(ev_name, ev_data)
        except (asyncio.CancelledError, GeneratorExit):
            cancel_event.set()
            task.cancel()
        finally:
            cancel_event.set()
            if not task.done():
                try:
                    await asyncio.wait_for(task, timeout=2.0)
                except Exception:
                    task.cancel()
            stream_registry.unregister(stream_id)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/stop/{stream_id}")
async def stop_chat_stream(
    stream_id: str,
    current_user: User = Depends(get_current_user),
) -> dict[str, bool]:
    del current_user
    ok = stream_registry.cancel(stream_id)
    return {"ok": ok}


@router.post("/enhance-prompt")
async def enhance_prompt(
    body: EnhancePromptRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    del current_user
    model_id = body.model_id or get_settings().default_fast_model or get_settings().default_chat_model
    try:
        raw = await complete_text(
            db,
            model_id=model_id,
            prompt=body.prompt.strip(),
            system=PROMPT_ENHANCER_SYSTEM,
            temperature=0.4,
            max_tokens=600,
        )
        clean, _ = strip_think_tags(raw)
        enhanced, chips = _parse_enhance_response(clean, body.prompt.strip())
    except Exception as exc:
        logger.warning("Prompt enhancement failed: %s", exc)
        enhanced = body.prompt.strip()
        chips = ["Step-by-step", "Add examples", "Be concise"]
    return {"enhanced_prompt": enhanced, "chips": chips}


@router.post("/compact/{conversation_id}")
async def compact_conversation(
    conversation_id: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    conv = await db.get(Conversation, conversation_id)
    if conv is None or conv.user_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversation not found")

    stmt = (
        select(Message)
        .where(Message.conversation_id == conv.id)
        .order_by(Message.created_at.asc())
    )
    all_messages = list((await db.execute(stmt)).scalars().all())
    branch = build_branch_messages(all_messages, conv.active_leaf_id)

    if not branch:
        return {"summary": conv.summary or "", "context_tokens_used": 0}

    transcript_lines: list[str] = []
    if conv.summary:
        transcript_lines.append(f"PREVIOUS SUMMARY:\n{conv.summary}\n")
    for m in branch:
        if (m.content or "").strip():
            transcript_lines.append(f"{m.role.upper()}: {m.content[:2000]}")
    transcript = "\n\n".join(transcript_lines)[-24000:]

    model_id = get_settings().default_fast_model or conv.model_id or get_settings().default_chat_model
    try:
        raw = await complete_text(
            db,
            model_id=model_id,
            prompt=transcript,
            system=COMPACTION_SYSTEM,
            temperature=0.3,
            max_tokens=800,
        )
        summary, _ = strip_think_tags(raw)
        summary = summary.strip() or conv.summary
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=f"Compaction failed: {exc}") from exc

    tokens_used = count_messages_tokens([{"role": "system", "content": summary}])
    conv.summary = summary
    conv.context_tokens_used = tokens_used
    conv.updated_at = datetime.now(timezone.utc)
    await db.commit()

    return {"summary": summary, "context_tokens_used": tokens_used}
