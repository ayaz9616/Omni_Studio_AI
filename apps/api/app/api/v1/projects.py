from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.db.models import FileRecord, Project, User
from app.db.session import get_db

router = APIRouter(prefix="/projects", tags=["projects"])


def _serialize_project(p: Project) -> dict[str, Any]:
    return {
        "id": p.id,
        "user_id": p.user_id,
        "name": p.name,
        "description": p.description,
        "icon": p.icon,
        "color": p.color,
        "system_instructions": p.system_instructions,
        "default_model": p.default_model,
        "is_archived": p.is_archived,
        "created_at": p.created_at.isoformat() if p.created_at else None,
        "updated_at": p.updated_at.isoformat() if p.updated_at else None,
    }


def _serialize_file(f: FileRecord) -> dict[str, Any]:
    return {
        "id": f.id,
        "user_id": f.user_id,
        "project_id": f.project_id,
        "conversation_id": f.conversation_id,
        "filename": f.filename,
        "mime_type": f.mime_type,
        "file_kind": f.file_kind,
        "size_bytes": f.size_bytes,
        "page_count": f.page_count,
        "index_status": f.index_status,
        "metadata_json": f.metadata_json or {},
        "created_at": f.created_at.isoformat() if f.created_at else None,
    }


class CreateProjectRequest(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    description: str = ""
    icon: str = Field(default="folder", max_length=40)
    color: str = Field(default="#6366f1", max_length=30)
    system_instructions: str = ""
    default_model: Optional[str] = Field(default=None, max_length=200)


class UpdateProjectRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=160)
    description: Optional[str] = None
    icon: Optional[str] = Field(default=None, max_length=40)
    color: Optional[str] = Field(default=None, max_length=30)
    system_instructions: Optional[str] = None
    default_model: Optional[str] = Field(default=None, max_length=200)
    is_archived: Optional[bool] = None


@router.get("")
async def list_projects(
    archived: Optional[bool] = Query(default=False),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    stmt = select(Project).where(Project.user_id == user.id)
    if archived is not None:
        stmt = stmt.where(Project.is_archived.is_(archived))
    stmt = stmt.order_by(desc(Project.updated_at))
    res = await db.execute(stmt)
    return [_serialize_project(p) for p in res.scalars().all()]


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_project(
    body: CreateProjectRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    project = Project(
        user_id=user.id,
        name=body.name.strip(),
        description=body.description,
        icon=body.icon,
        color=body.color,
        system_instructions=body.system_instructions,
        default_model=body.default_model,
    )
    db.add(project)
    await db.commit()
    await db.refresh(project)
    return _serialize_project(project)


@router.get("/{project_id}")
async def get_project(
    project_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    project = (
        await db.execute(select(Project).where(Project.id == project_id, Project.user_id == user.id))
    ).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Project not found")
    return _serialize_project(project)


@router.patch("/{project_id}")
async def update_project(
    project_id: str,
    body: UpdateProjectRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    project = (
        await db.execute(select(Project).where(Project.id == project_id, Project.user_id == user.id))
    ).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Project not found")

    if body.name is not None:
        project.name = body.name.strip() or project.name
    if body.description is not None:
        project.description = body.description
    if body.icon is not None:
        project.icon = body.icon
    if body.color is not None:
        project.color = body.color
    if body.system_instructions is not None:
        project.system_instructions = body.system_instructions
    if "default_model" in body.model_fields_set:
        project.default_model = body.default_model
    if body.is_archived is not None:
        project.is_archived = body.is_archived

    await db.commit()
    await db.refresh(project)
    return _serialize_project(project)


@router.delete("/{project_id}")
async def delete_project(
    project_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    project = (
        await db.execute(select(Project).where(Project.id == project_id, Project.user_id == user.id))
    ).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Project not found")
    await db.delete(project)
    await db.commit()
    return {"ok": True}


@router.get("/{project_id}/files")
async def list_project_files(
    project_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    project = (
        await db.execute(select(Project.id).where(Project.id == project_id, Project.user_id == user.id))
    ).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Project not found")

    res = await db.execute(
        select(FileRecord)
        .where(FileRecord.project_id == project_id, FileRecord.user_id == user.id)
        .order_by(desc(FileRecord.created_at))
    )
    return [_serialize_file(f) for f in res.scalars().all()]
