from __future__ import annotations

from collections import defaultdict
from typing import Any, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import asc, delete, desc, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import get_settings
from app.db.models import Conversation, Message, User
from app.db.session import get_db
from app.services.exports import (
    export_all_conversations_html,
    export_all_conversations_json,
    export_conversation_html,
    export_conversation_json,
    export_conversation_markdown,
    safe_filename,
)

router = APIRouter(prefix="/conversations", tags=["conversations"])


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
        "metadata_json": conv.metadata_json or {},
        "created_at": conv.created_at.isoformat() if conv.created_at else None,
        "updated_at": conv.updated_at.isoformat() if conv.updated_at else None,
    }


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
        "created_at": msg.created_at.isoformat() if msg.created_at else None,
    }


def build_branch_tree(conv: Conversation, messages: list[Message]) -> tuple[list[str], dict[str, list[str]]]:
    """Compute ordered sibling branches and active root-to-leaf message path."""
    branches_map: dict[str, list[str]] = defaultdict(list)
    by_id: dict[str, Message] = {}

    for msg in messages:
        by_id[msg.id] = msg
        key = msg.parent_id if msg.parent_id else "root"
        branches_map[key].append(msg.id)

    leaf_id: Optional[str] = None
    if conv.active_leaf_id and conv.active_leaf_id in by_id:
        leaf_id = conv.active_leaf_id
    elif messages:
        leaf_id = messages[-1].id

    active_path: list[str] = []
    visited: set[str] = set()
    cur_id = leaf_id
    while cur_id and cur_id in by_id and cur_id not in visited:
        visited.add(cur_id)
        active_path.append(cur_id)
        cur_id = by_id[cur_id].parent_id
    active_path.reverse()

    return active_path, dict(branches_map)


class CreateConversationRequest(BaseModel):
    title: str = Field(default="New chat", max_length=240)
    project_id: Optional[str] = None
    assistant_id: Optional[str] = None
    model_id: Optional[str] = None
    mode: str = Field(default="chat", max_length=40)
    thinking_effort: str = Field(default="medium", max_length=20)
    is_temporary: bool = False


class UpdateConversationRequest(BaseModel):
    title: Optional[str] = Field(default=None, max_length=240)
    project_id: Optional[str] = None
    model_id: Optional[str] = None
    thinking_effort: Optional[str] = None
    is_pinned: Optional[bool] = None
    is_archived: Optional[bool] = None
    active_leaf_id: Optional[str] = None


class FeedbackRequest(BaseModel):
    feedback: Optional[int] = Field(default=None, ge=-1, le=1)
    note: str = Field(default="", max_length=2000)


class WipeAllRequest(BaseModel):
    confirm: bool = False


@router.get("")
async def list_conversations(
    q: Optional[str] = Query(default=None),
    project_id: Optional[str] = Query(default=None),
    archived: Optional[bool] = Query(default=False),
    pinned: Optional[bool] = Query(default=None),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    stmt = select(Conversation).where(Conversation.user_id == user.id)
    if archived is not None:
        stmt = stmt.where(Conversation.is_archived.is_(archived))
    if project_id:
        stmt = stmt.where(Conversation.project_id == project_id)
    if pinned is not None:
        stmt = stmt.where(Conversation.is_pinned.is_(pinned))
    if q and q.strip():
        pattern = f"%{q.strip()}%"
        msg_match_subq = (
            select(Message.conversation_id)
            .join(Conversation, Conversation.id == Message.conversation_id)
            .where(Conversation.user_id == user.id, Message.content.ilike(pattern))
        )
        stmt = stmt.where(or_(Conversation.title.ilike(pattern), Conversation.id.in_(msg_match_subq)))

    stmt = stmt.order_by(desc(Conversation.is_pinned), desc(Conversation.updated_at))
    res = await db.execute(stmt)
    return [serialize_conversation(c) for c in res.scalars().all()]


@router.get("/export-all")
async def export_all_conversations(
    format: str = Query(default="json", pattern="^(json|html)$"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    convs = list(
        (
            await db.execute(
                select(Conversation)
                .where(Conversation.user_id == user.id)
                .order_by(desc(Conversation.updated_at))
            )
        ).scalars().all()
    )
    bundles: list[dict[str, Any]] = []
    for conv in convs:
        msgs = list(
            (
                await db.execute(
                    select(Message)
                    .where(Message.conversation_id == conv.id)
                    .order_by(asc(Message.created_at), asc(Message.id))
                )
            ).scalars().all()
        )
        bundles.append(
            {
                "conversation": serialize_conversation(conv),
                "messages": [serialize_message(m) for m in msgs],
            }
        )

    if format == "html":
        data = export_all_conversations_html(bundles)
        return Response(
            content=data,
            media_type="text/html; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="omnistudio-conversations.html"'},
        )
    data = export_all_conversations_json(bundles)
    return Response(
        content=data,
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="omnistudio-conversations.json"'},
    )


@router.delete("/wipe-all")
async def wipe_all_conversations(
    body: WipeAllRequest = Body(...),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    if not body.confirm:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Must pass {\"confirm\": true} to wipe all conversations",
        )
    result = await db.execute(delete(Conversation).where(Conversation.user_id == user.id))
    await db.commit()
    return {"ok": True, "deleted_count": int(result.rowcount or 0)}


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_conversation(
    body: CreateConversationRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    settings = get_settings()
    conv = Conversation(
        user_id=user.id,
        project_id=body.project_id,
        assistant_id=body.assistant_id,
        title=body.title.strip() or "New chat",
        model_id=(body.model_id or settings.default_chat_model).strip(),
        mode=body.mode,
        thinking_effort=body.thinking_effort,
        is_temporary=body.is_temporary,
        metadata_json={},
    )
    db.add(conv)
    await db.commit()
    await db.refresh(conv)
    return serialize_conversation(conv)


@router.get("/{conversation_id}")
async def get_conversation(
    conversation_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    conv = (
        await db.execute(
            select(Conversation).where(Conversation.id == conversation_id, Conversation.user_id == user.id)
        )
    ).scalar_one_or_none()
    if conv is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversation not found")

    msgs = list(
        (
            await db.execute(
                select(Message)
                .where(Message.conversation_id == conv.id)
                .order_by(asc(Message.created_at), asc(Message.id))
            )
        ).scalars().all()
    )
    active_path_ids, branches = build_branch_tree(conv, msgs)
    return {
        "conversation": serialize_conversation(conv),
        "messages": [serialize_message(m) for m in msgs],
        "active_path_ids": active_path_ids,
        "branches": branches,
    }


@router.patch("/{conversation_id}")
async def update_conversation(
    conversation_id: str,
    body: UpdateConversationRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    conv = (
        await db.execute(
            select(Conversation).where(Conversation.id == conversation_id, Conversation.user_id == user.id)
        )
    ).scalar_one_or_none()
    if conv is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversation not found")

    if body.title is not None:
        conv.title = body.title.strip() or conv.title
    if "project_id" in body.model_fields_set:
        conv.project_id = body.project_id
    if body.model_id is not None:
        conv.model_id = body.model_id.strip()
    if body.thinking_effort is not None:
        conv.thinking_effort = body.thinking_effort.strip()
    if body.is_pinned is not None:
        conv.is_pinned = body.is_pinned
    if body.is_archived is not None:
        conv.is_archived = body.is_archived
    if body.active_leaf_id is not None:
        exists = (
            await db.execute(
                select(Message.id).where(Message.id == body.active_leaf_id, Message.conversation_id == conv.id)
            )
        ).scalar_one_or_none()
        if exists is None:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="active_leaf_id not in conversation")
        conv.active_leaf_id = body.active_leaf_id

    await db.commit()
    await db.refresh(conv)
    return serialize_conversation(conv)


@router.delete("/{conversation_id}")
async def delete_conversation(
    conversation_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    conv = (
        await db.execute(
            select(Conversation).where(Conversation.id == conversation_id, Conversation.user_id == user.id)
        )
    ).scalar_one_or_none()
    if conv is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversation not found")
    await db.delete(conv)
    await db.commit()
    return {"ok": True}


@router.post("/{conversation_id}/messages/{msg_id}/feedback")
async def message_feedback(
    conversation_id: str,
    msg_id: str,
    body: FeedbackRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    conv = (
        await db.execute(
            select(Conversation.id).where(Conversation.id == conversation_id, Conversation.user_id == user.id)
        )
    ).scalar_one_or_none()
    if conv is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversation not found")

    msg = (
        await db.execute(
            select(Message).where(Message.id == msg_id, Message.conversation_id == conversation_id)
        )
    ).scalar_one_or_none()
    if msg is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Message not found")

    if body.feedback not in (None, -1, 1):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="feedback must be 1, -1, or null")

    msg.feedback = body.feedback
    msg.feedback_note = body.note or ""
    await db.commit()
    await db.refresh(msg)
    return serialize_message(msg)


@router.post("/{conversation_id}/export")
async def export_single_conversation(
    conversation_id: str,
    format: str = Query(default="markdown", pattern="^(json|html|markdown|md)$"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    conv = (
        await db.execute(
            select(Conversation).where(Conversation.id == conversation_id, Conversation.user_id == user.id)
        )
    ).scalar_one_or_none()
    if conv is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversation not found")

    msgs = list(
        (
            await db.execute(
                select(Message)
                .where(Message.conversation_id == conv.id)
                .order_by(asc(Message.created_at), asc(Message.id))
            )
        ).scalars().all()
    )
    conv_dict = serialize_conversation(conv)
    msg_dicts = [serialize_message(m) for m in msgs]

    fmt = "markdown" if format == "md" else format
    if fmt == "json":
        data = export_conversation_json(conv_dict, msg_dicts)
        return Response(
            content=data,
            media_type="application/json; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{safe_filename(conv.title, "json")}"'},
        )
    if fmt == "html":
        data = export_conversation_html(conv_dict, msg_dicts)
        return Response(
            content=data,
            media_type="text/html; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{safe_filename(conv.title, "html")}"'},
        )
    data = export_conversation_markdown(conv_dict, msg_dicts)
    return Response(
        content=data,
        media_type="text/markdown; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{safe_filename(conv.title, "md")}"'},
    )
