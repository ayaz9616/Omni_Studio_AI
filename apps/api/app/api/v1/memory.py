from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import asc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.db.models import Conversation, MemoryItem, Message, User
from app.db.session import get_db
from app.services.memory import (
    create_memory,
    delete_memory,
    extract_memories_from_turn,
    list_memories,
    update_memory,
)

router = APIRouter(prefix="/memory", tags=["memory"])


def _serialize_memory(m: MemoryItem) -> dict[str, Any]:
    return {
        "id": m.id,
        "user_id": m.user_id,
        "category": m.category,
        "content": m.content,
        "source_conversation_id": m.source_conversation_id,
        "has_embedding": bool(m.embedding),
        "is_active": m.is_active,
        "created_at": m.created_at.isoformat() if m.created_at else None,
        "updated_at": m.updated_at.isoformat() if m.updated_at else None,
    }


class CreateMemoryRequest(BaseModel):
    content: str = Field(min_length=2, max_length=2000)
    category: str = Field(default="general", max_length=60)
    source_conversation_id: Optional[str] = None


class UpdateMemoryRequest(BaseModel):
    content: Optional[str] = Field(default=None, min_length=2, max_length=2000)
    category: Optional[str] = Field(default=None, max_length=60)
    is_active: Optional[bool] = None


@router.get("")
async def get_memories(
    category: Optional[str] = Query(default=None),
    q: Optional[str] = Query(default=None),
    active_only: bool = Query(default=False),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    items = await list_memories(db, user_id=user.id, category=category, q=q, active_only=active_only)
    return [_serialize_memory(m) for m in items]


@router.post("", status_code=status.HTTP_201_CREATED)
async def add_memory(
    body: CreateMemoryRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    item = await create_memory(
        db,
        user_id=user.id,
        content=body.content,
        category=body.category,
        source_conversation_id=body.source_conversation_id,
    )
    return _serialize_memory(item)


@router.patch("/{memory_id}")
async def patch_memory(
    memory_id: str,
    body: UpdateMemoryRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    item = await update_memory(
        db,
        user_id=user.id,
        memory_id=memory_id,
        content=body.content,
        category=body.category,
        is_active=body.is_active,
    )
    if item is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Memory item not found")
    return _serialize_memory(item)


@router.delete("/{memory_id}")
async def remove_memory(
    memory_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    deleted = await delete_memory(db, user_id=user.id, memory_id=memory_id)
    if not deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Memory item not found")
    return {"ok": True}


@router.post("/extract/{conversation_id}")
async def extract_from_conversation(
    conversation_id: str,
    model_id: Optional[str] = Query(default=None),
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
                .where(Message.conversation_id == conversation_id)
                .order_by(asc(Message.created_at), asc(Message.id))
            )
        ).scalars().all()
    )
    transcript = [{"role": m.role, "content": m.content} for m in msgs]
    created = await extract_memories_from_turn(
        db,
        user_id=user.id,
        conversation_id=conversation_id,
        transcript=transcript,
        model_id=model_id,
    )
    return {
        "created_count": len(created),
        "memories": [_serialize_memory(m) for m in created],
    }
