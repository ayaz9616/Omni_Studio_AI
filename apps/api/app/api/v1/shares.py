from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import asc, desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import get_settings
from app.core.security import generate_share_token
from app.db.models import Artifact, ArtifactVersion, Assistant, Conversation, Message, ShareLink, User
from app.db.session import get_db

router = APIRouter(prefix="/shares", tags=["shares"])


def _as_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _serialize_share(s: ShareLink) -> dict[str, Any]:
    base_url = get_settings().public_base_url.rstrip("/")
    return {
        "id": s.id,
        "token": s.token,
        "resource_type": s.resource_type,
        "resource_id": s.resource_id,
        "title": s.title,
        "visibility": s.visibility,
        "is_active": s.is_active,
        "expires_at": s.expires_at.isoformat() if s.expires_at else None,
        "share_url": f"{base_url}/share/{s.token}",
        "created_at": s.created_at.isoformat() if s.created_at else None,
    }


class CreateShareRequest(BaseModel):
    resource_type: str = Field(pattern="^(conversation|artifact|assistant)$")
    resource_id: str = Field(min_length=1, max_length=64)
    title: str = ""
    visibility: str = Field(default="unlisted", pattern="^(public|unlisted)$")
    expires_at: Optional[datetime] = None


@router.get("/public/{token}")
async def get_public_share(
    token: str,
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Public read-only snapshot; NO auth required and NEVER leaks user email or private identifiers."""
    share = (
        await db.execute(select(ShareLink).where(ShareLink.token == token, ShareLink.is_active.is_(True)))
    ).scalar_one_or_none()
    if share is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Share link not found or inactive")
    if share.expires_at and _as_utc(share.expires_at) <= datetime.now(timezone.utc):
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="Share link has expired")

    if share.resource_type == "conversation":
        conv = (
            await db.execute(select(Conversation).where(Conversation.id == share.resource_id))
        ).scalar_one_or_none()
        if conv is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Shared conversation no longer exists")
        msgs = list(
            (
                await db.execute(
                    select(Message)
                    .where(Message.conversation_id == conv.id)
                    .order_by(asc(Message.created_at), asc(Message.id))
                )
            ).scalars().all()
        )
        return {
            "resource_type": "conversation",
            "title": share.title or conv.title,
            "visibility": share.visibility,
            "created_at": share.created_at.isoformat() if share.created_at else None,
            "snapshot": {
                "title": conv.title,
                "model_id": conv.model_id,
                "mode": conv.mode,
                "created_at": conv.created_at.isoformat() if conv.created_at else None,
                "messages": [
                    {
                        "id": m.id,
                        "parent_id": m.parent_id,
                        "role": m.role,
                        "content": m.content,
                        "thought_process": m.thought_process,
                        "model_id": m.model_id,
                        "citations": m.citations or [],
                        "follow_ups": m.follow_ups or [],
                        "created_at": m.created_at.isoformat() if m.created_at else None,
                    }
                    for m in msgs
                ],
            },
        }

    if share.resource_type == "artifact":
        art = (
            await db.execute(select(Artifact).where(Artifact.id == share.resource_id))
        ).scalar_one_or_none()
        if art is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Shared artifact no longer exists")
        versions = list(
            (
                await db.execute(
                    select(ArtifactVersion)
                    .where(ArtifactVersion.artifact_id == art.id)
                    .order_by(desc(ArtifactVersion.version))
                )
            ).scalars().all()
        )
        return {
            "resource_type": "artifact",
            "title": share.title or art.title,
            "visibility": share.visibility,
            "created_at": share.created_at.isoformat() if share.created_at else None,
            "snapshot": {
                "title": art.title,
                "kind": art.kind,
                "language": art.language,
                "current_content": art.current_content,
                "current_version": art.current_version,
                "updated_at": art.updated_at.isoformat() if art.updated_at else None,
                "versions": [
                    {
                        "version": v.version,
                        "content": v.content,
                        "note": v.note,
                        "created_at": v.created_at.isoformat() if v.created_at else None,
                    }
                    for v in versions
                ],
            },
        }

    if share.resource_type == "assistant":
        ast = (
            await db.execute(select(Assistant).where(Assistant.id == share.resource_id))
        ).scalar_one_or_none()
        if ast is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Shared assistant no longer exists")
        return {
            "resource_type": "assistant",
            "title": share.title or ast.name,
            "visibility": share.visibility,
            "created_at": share.created_at.isoformat() if share.created_at else None,
            "snapshot": {
                "name": ast.name,
                "description": ast.description,
                "avatar": ast.avatar,
                "system_prompt": ast.system_prompt,
                "model_id": ast.model_id,
                "temperature": ast.temperature,
                "thinking_effort": ast.thinking_effort,
                "starter_prompts": ast.starter_prompts or [],
                "enabled_tools": ast.enabled_tools or [],
            },
        }

    raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Unsupported share resource type")


@router.get("")
async def list_shares(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    res = await db.execute(
        select(ShareLink).where(ShareLink.user_id == user.id).order_by(desc(ShareLink.created_at))
    )
    return [_serialize_share(s) for s in res.scalars().all()]


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_share(
    body: CreateShareRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    derived_title = body.title.strip()
    if body.resource_type == "conversation":
        obj = (
            await db.execute(
                select(Conversation).where(Conversation.id == body.resource_id, Conversation.user_id == user.id)
            )
        ).scalar_one_or_none()
        if obj is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Conversation not found")
        derived_title = derived_title or obj.title
    elif body.resource_type == "artifact":
        obj = (
            await db.execute(
                select(Artifact).where(Artifact.id == body.resource_id, Artifact.user_id == user.id)
            )
        ).scalar_one_or_none()
        if obj is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Artifact not found")
        derived_title = derived_title or obj.title
    else:
        obj = (
            await db.execute(
                select(Assistant).where(Assistant.id == body.resource_id, Assistant.user_id == user.id)
            )
        ).scalar_one_or_none()
        if obj is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Assistant not found")
        derived_title = derived_title or obj.name

    link = ShareLink(
        token=generate_share_token(),
        user_id=user.id,
        resource_type=body.resource_type,
        resource_id=body.resource_id,
        title=derived_title,
        visibility=body.visibility,
        is_active=True,
        expires_at=body.expires_at,
    )
    db.add(link)
    await db.commit()
    await db.refresh(link)
    return _serialize_share(link)


@router.delete("/{share_id}")
async def delete_share(
    share_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    link = (
        await db.execute(
            select(ShareLink).where(ShareLink.id == share_id, ShareLink.user_id == user.id)
        )
    ).scalar_one_or_none()
    if link is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Share link not found")
    await db.delete(link)
    await db.commit()
    return {"ok": True}
