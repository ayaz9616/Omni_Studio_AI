from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.db.models import Artifact, ArtifactVersion, User
from app.db.session import get_db
from app.providers import registry
from app.services.exports import export_artifact, safe_filename

router = APIRouter(prefix="/artifacts", tags=["artifacts"])


def serialize_artifact(a: Artifact) -> dict[str, Any]:
    return {
        "id": a.id,
        "user_id": a.user_id,
        "conversation_id": a.conversation_id,
        "title": a.title,
        "kind": a.kind,
        "language": a.language,
        "current_content": a.current_content,
        "current_version": a.current_version,
        "metadata_json": a.metadata_json or {},
        "created_at": a.created_at.isoformat() if a.created_at else None,
        "updated_at": a.updated_at.isoformat() if a.updated_at else None,
    }


def serialize_version(v: ArtifactVersion) -> dict[str, Any]:
    return {
        "id": v.id,
        "artifact_id": v.artifact_id,
        "version": v.version,
        "content": v.content,
        "note": v.note,
        "created_at": v.created_at.isoformat() if v.created_at else None,
    }


class CreateArtifactRequest(BaseModel):
    title: str = Field(min_length=1, max_length=240)
    kind: str = Field(default="markdown", max_length=40)
    language: str = Field(default="markdown", max_length=40)
    content: str = ""
    conversation_id: Optional[str] = None
    note: str = Field(default="Initial version", max_length=240)
    metadata_json: dict[str, Any] = Field(default_factory=dict)


class UpdateArtifactRequest(BaseModel):
    title: Optional[str] = Field(default=None, min_length=1, max_length=240)
    kind: Optional[str] = Field(default=None, max_length=40)
    language: Optional[str] = Field(default=None, max_length=40)
    content: Optional[str] = None
    current_content: Optional[str] = None
    note: str = Field(default="Updated content", max_length=240)
    metadata_json: Optional[dict[str, Any]] = None


class InlineEditRequest(BaseModel):
    selected_text: str = Field(min_length=1)
    instruction: str = Field(min_length=1, max_length=2000)
    model_id: Optional[str] = None


@router.get("")
async def list_artifacts(
    conversation_id: Optional[str] = Query(default=None),
    kind: Optional[str] = Query(default=None),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    stmt = select(Artifact).where(Artifact.user_id == user.id)
    if conversation_id:
        stmt = stmt.where(Artifact.conversation_id == conversation_id)
    if kind:
        stmt = stmt.where(Artifact.kind == kind)
    stmt = stmt.order_by(desc(Artifact.updated_at))
    res = await db.execute(stmt)
    return [serialize_artifact(a) for a in res.scalars().all()]


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_artifact(
    body: CreateArtifactRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    artifact = Artifact(
        user_id=user.id,
        conversation_id=body.conversation_id,
        title=body.title.strip(),
        kind=body.kind.strip().lower(),
        language=body.language.strip().lower(),
        current_content=body.content,
        current_version=1,
        metadata_json=body.metadata_json,
    )
    db.add(artifact)
    await db.flush()
    db.add(
        ArtifactVersion(
            artifact_id=artifact.id,
            version=1,
            content=body.content,
            note=body.note,
        )
    )
    await db.commit()
    await db.refresh(artifact)
    return serialize_artifact(artifact)


@router.get("/{artifact_id}")
async def get_artifact(
    artifact_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    artifact = (
        await db.execute(select(Artifact).where(Artifact.id == artifact_id, Artifact.user_id == user.id))
    ).scalar_one_or_none()
    if artifact is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Artifact not found")
    return serialize_artifact(artifact)


@router.patch("/{artifact_id}")
async def update_artifact(
    artifact_id: str,
    body: UpdateArtifactRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    artifact = (
        await db.execute(select(Artifact).where(Artifact.id == artifact_id, Artifact.user_id == user.id))
    ).scalar_one_or_none()
    if artifact is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Artifact not found")

    if body.title is not None:
        artifact.title = body.title.strip() or artifact.title
    if body.kind is not None:
        artifact.kind = body.kind.strip().lower()
    if body.language is not None:
        artifact.language = body.language.strip().lower()
    if body.metadata_json is not None:
        merged = dict(artifact.metadata_json or {})
        merged.update(body.metadata_json)
        artifact.metadata_json = merged

    new_content = body.content if body.content is not None else body.current_content
    if new_content is not None and new_content != artifact.current_content:
        next_ver = artifact.current_version + 1
        artifact.current_content = new_content
        artifact.current_version = next_ver
        db.add(
            ArtifactVersion(
                artifact_id=artifact.id,
                version=next_ver,
                content=new_content,
                note=body.note,
            )
        )

    await db.commit()
    await db.refresh(artifact)
    return serialize_artifact(artifact)


@router.delete("/{artifact_id}")
async def delete_artifact(
    artifact_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    artifact = (
        await db.execute(select(Artifact).where(Artifact.id == artifact_id, Artifact.user_id == user.id))
    ).scalar_one_or_none()
    if artifact is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Artifact not found")
    await db.delete(artifact)
    await db.commit()
    return {"ok": True}


@router.get("/{artifact_id}/versions")
async def list_artifact_versions(
    artifact_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    artifact = (
        await db.execute(select(Artifact.id).where(Artifact.id == artifact_id, Artifact.user_id == user.id))
    ).scalar_one_or_none()
    if artifact is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Artifact not found")
    res = await db.execute(
        select(ArtifactVersion)
        .where(ArtifactVersion.artifact_id == artifact_id)
        .order_by(desc(ArtifactVersion.version))
    )
    return [serialize_version(v) for v in res.scalars().all()]


@router.post("/{artifact_id}/restore/{version}")
async def restore_artifact_version(
    artifact_id: str,
    version: int,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    artifact = (
        await db.execute(select(Artifact).where(Artifact.id == artifact_id, Artifact.user_id == user.id))
    ).scalar_one_or_none()
    if artifact is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Artifact not found")

    target = (
        await db.execute(
            select(ArtifactVersion).where(
                ArtifactVersion.artifact_id == artifact_id,
                ArtifactVersion.version == version,
            )
        )
    ).scalar_one_or_none()
    if target is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Version not found")

    next_ver = artifact.current_version + 1
    artifact.current_content = target.content
    artifact.current_version = next_ver
    db.add(
        ArtifactVersion(
            artifact_id=artifact.id,
            version=next_ver,
            content=target.content,
            note=f"Restored from v{version}",
        )
    )
    await db.commit()
    await db.refresh(artifact)
    return serialize_artifact(artifact)


@router.post("/{artifact_id}/inline-edit")
async def inline_edit_artifact(
    artifact_id: str,
    body: InlineEditRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    artifact = (
        await db.execute(select(Artifact).where(Artifact.id == artifact_id, Artifact.user_id == user.id))
    ).scalar_one_or_none()
    if artifact is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Artifact not found")

    if body.selected_text not in artifact.current_content:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Selected text was not found in the current artifact content",
        )

    system_prompt = (
        "You are a surgical document/code editor. Rewrite ONLY the selected snippet according to the user's "
        "instruction. Output strictly the replacement text with no explanations, no surrounding quotes, and "
        "no markdown code fences unless the selected text itself already uses them."
    )
    user_prompt = (
        f"Artifact title: {artifact.title}\n"
        f"Artifact kind/language: {artifact.kind} / {artifact.language}\n\n"
        f"Full context (for reference only — DO NOT return the full document):\n{artifact.current_content[:6000]}\n\n"
        f"Selected text to rewrite:\n{body.selected_text}\n\n"
        f"Instruction: {body.instruction}\n\n"
        "Return ONLY the rewritten replacement text for the selection:"
    )

    try:
        rewritten = await registry.complete_text(
            db,
            model_id=body.model_id,
            prompt=user_prompt,
            system=system_prompt,
            temperature=0.2,
            max_tokens=2048,
            user_id=user.id,
        )
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"LLM inline edit failed: {exc}",
        ) from exc

    replacement = rewritten.strip("\r\n")
    if not replacement:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Model returned empty replacement")

    updated_content = artifact.current_content.replace(body.selected_text, replacement, 1)
    next_ver = artifact.current_version + 1
    artifact.current_content = updated_content
    artifact.current_version = next_ver
    db.add(
        ArtifactVersion(
            artifact_id=artifact.id,
            version=next_ver,
            content=updated_content,
            note=f"Inline edit: {body.instruction[:180]}",
        )
    )
    await db.commit()
    await db.refresh(artifact)

    return {
        "artifact": serialize_artifact(artifact),
        "replacement_text": replacement,
        "version": next_ver,
    }


@router.get("/{artifact_id}/export")
async def export_artifact_endpoint(
    artifact_id: str,
    format: str = Query(default="md", pattern="^(pdf|docx|xlsx|pptx|csv|md|markdown|html)$"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    artifact = (
        await db.execute(select(Artifact).where(Artifact.id == artifact_id, Artifact.user_id == user.id))
    ).scalar_one_or_none()
    if artifact is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Artifact not found")

    data, media_type, ext = export_artifact(
        title=artifact.title,
        content=artifact.current_content,
        fmt=format,
        language=artifact.language,
    )
    filename = safe_filename(artifact.title, ext)
    return Response(
        content=data,
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
