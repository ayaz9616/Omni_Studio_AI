from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import get_settings
from app.core.security import generate_share_token
from app.db.models import Assistant, ShareLink, User
from app.db.session import get_db

router = APIRouter(prefix="/assistants", tags=["assistants"])


def serialize_assistant(a: Assistant) -> dict[str, Any]:
    return {
        "id": a.id,
        "user_id": a.user_id,
        "name": a.name,
        "description": a.description,
        "avatar": a.avatar,
        "system_prompt": a.system_prompt,
        "model_id": a.model_id,
        "temperature": a.temperature,
        "thinking_effort": a.thinking_effort,
        "enabled_tools": a.enabled_tools or [],
        "file_ids": a.file_ids or [],
        "starter_prompts": a.starter_prompts or [],
        "is_public": a.is_public,
        "share_token": a.share_token,
        "created_at": a.created_at.isoformat() if a.created_at else None,
        "updated_at": a.updated_at.isoformat() if a.updated_at else None,
    }


class CreateAssistantRequest(BaseModel):
    name: str = Field(min_length=1, max_length=140)
    description: str = ""
    avatar: str = Field(default="sparkles", max_length=80)
    system_prompt: str = ""
    model_id: Optional[str] = Field(default=None, max_length=200)
    temperature: float = Field(default=0.7, ge=0.0, le=2.0)
    thinking_effort: str = Field(default="medium", max_length=20)
    enabled_tools: list[str] = Field(default_factory=list)
    file_ids: list[str] = Field(default_factory=list)
    starter_prompts: list[str] = Field(default_factory=list)
    is_public: bool = False


class UpdateAssistantRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=140)
    description: Optional[str] = None
    avatar: Optional[str] = Field(default=None, max_length=80)
    system_prompt: Optional[str] = None
    model_id: Optional[str] = Field(default=None, max_length=200)
    temperature: Optional[float] = Field(default=None, ge=0.0, le=2.0)
    thinking_effort: Optional[str] = Field(default=None, max_length=20)
    enabled_tools: Optional[list[str]] = None
    file_ids: Optional[list[str]] = None
    starter_prompts: Optional[list[str]] = None
    is_public: Optional[bool] = None


@router.get("")
async def list_assistants(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    res = await db.execute(
        select(Assistant).where(Assistant.user_id == user.id).order_by(desc(Assistant.updated_at))
    )
    return [serialize_assistant(a) for a in res.scalars().all()]


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_assistant(
    body: CreateAssistantRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    assistant = Assistant(
        user_id=user.id,
        name=body.name.strip(),
        description=body.description,
        avatar=body.avatar,
        system_prompt=body.system_prompt,
        model_id=body.model_id,
        temperature=body.temperature,
        thinking_effort=body.thinking_effort,
        enabled_tools=body.enabled_tools,
        file_ids=body.file_ids,
        starter_prompts=body.starter_prompts,
        is_public=body.is_public,
    )
    db.add(assistant)
    await db.commit()
    await db.refresh(assistant)
    return serialize_assistant(assistant)


@router.get("/{assistant_id}")
async def get_assistant(
    assistant_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    assistant = (
        await db.execute(
            select(Assistant).where(Assistant.id == assistant_id, Assistant.user_id == user.id)
        )
    ).scalar_one_or_none()
    if assistant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Assistant not found")
    return serialize_assistant(assistant)


@router.patch("/{assistant_id}")
async def update_assistant(
    assistant_id: str,
    body: UpdateAssistantRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    assistant = (
        await db.execute(
            select(Assistant).where(Assistant.id == assistant_id, Assistant.user_id == user.id)
        )
    ).scalar_one_or_none()
    if assistant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Assistant not found")

    if body.name is not None:
        assistant.name = body.name.strip() or assistant.name
    if body.description is not None:
        assistant.description = body.description
    if body.avatar is not None:
        assistant.avatar = body.avatar
    if body.system_prompt is not None:
        assistant.system_prompt = body.system_prompt
    if "model_id" in body.model_fields_set:
        assistant.model_id = body.model_id
    if body.temperature is not None:
        assistant.temperature = body.temperature
    if body.thinking_effort is not None:
        assistant.thinking_effort = body.thinking_effort
    if body.enabled_tools is not None:
        assistant.enabled_tools = body.enabled_tools
    if body.file_ids is not None:
        assistant.file_ids = body.file_ids
    if body.starter_prompts is not None:
        assistant.starter_prompts = body.starter_prompts
    if body.is_public is not None:
        assistant.is_public = body.is_public

    await db.commit()
    await db.refresh(assistant)
    return serialize_assistant(assistant)


@router.delete("/{assistant_id}")
async def delete_assistant(
    assistant_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    assistant = (
        await db.execute(
            select(Assistant).where(Assistant.id == assistant_id, Assistant.user_id == user.id)
        )
    ).scalar_one_or_none()
    if assistant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Assistant not found")
    await db.delete(assistant)
    await db.commit()
    return {"ok": True}


@router.post("/{assistant_id}/share")
async def share_assistant(
    assistant_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    assistant = (
        await db.execute(
            select(Assistant).where(Assistant.id == assistant_id, Assistant.user_id == user.id)
        )
    ).scalar_one_or_none()
    if assistant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Assistant not found")

    assistant.is_public = True
    if not assistant.share_token:
        assistant.share_token = generate_share_token()

    existing_link = (
        await db.execute(
            select(ShareLink).where(
                ShareLink.token == assistant.share_token,
                ShareLink.user_id == user.id,
            )
        )
    ).scalar_one_or_none()
    if existing_link is None:
        db.add(
            ShareLink(
                token=assistant.share_token,
                user_id=user.id,
                resource_type="assistant",
                resource_id=assistant.id,
                title=assistant.name,
                visibility="public",
                is_active=True,
            )
        )
    else:
        existing_link.is_active = True

    await db.commit()
    await db.refresh(assistant)
    base_url = get_settings().public_base_url.rstrip("/")
    return {
        "assistant": serialize_assistant(assistant),
        "share_token": assistant.share_token,
        "share_url": f"{base_url}/share/{assistant.share_token}",
    }
