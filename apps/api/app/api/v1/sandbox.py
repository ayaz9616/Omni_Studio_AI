from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from sqlalchemy.ext.asyncio import AsyncSession
from pydantic import BaseModel, Field

from app.api.deps import get_current_user
from app.core.config import get_settings
from app.core.security import resolve_safe_path
from app.db.models import User
from app.db.session import get_db
from app.services.sandbox import (
    delete_workspace_file,
    execute_code,
    get_workspace_status,
    list_workspace_files,
    read_workspace_file,
    run_git_action,
    run_terminal_command,
    write_workspace_file,
)

router = APIRouter(prefix="/sandbox", tags=["sandbox"])


class ExecuteRequest(BaseModel):
    language: Literal["python", "node"] = "python"
    code: str = Field(..., min_length=1)
    timeout: int | None = Field(default=None, ge=1, le=120)


class FileReadRequest(BaseModel):
    path: str


class FileWriteRequest(BaseModel):
    path: str
    content: str
    note: str = ""


class FileDeleteRequest(BaseModel):
    path: str
    note: str = ""


class TerminalRequest(BaseModel):
    command: str = Field(..., min_length=1)
    cwd: str = ""
    timeout: int = Field(default=60, ge=1, le=300)


class GitRequest(BaseModel):
    action: Literal["status", "diff", "log", "commit"]
    message: str = ""
    cwd: str = ""


@router.get("/status")
async def sandbox_status(
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await get_workspace_status()


@router.post("/execute")
async def sandbox_execute(
    body: ExecuteRequest,
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await execute_code(body.language, body.code, body.timeout)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/exports/{run_id}/{filename}")
async def sandbox_export_download(
    run_id: str,
    filename: str,
    current_user: User = Depends(get_current_user),
) -> FileResponse:
    base = get_settings().export_dir / "sandbox"
    try:
        target = resolve_safe_path(base, f"{run_id}/{filename}")
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Export artifact not found.")
    return FileResponse(path=str(target), filename=target.name)


@router.get("/files")
async def sandbox_list_files(
    path: str = Query(default=""),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return list_workspace_files(path)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/files/read")
async def sandbox_read_file(
    body: FileReadRequest,
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return read_workspace_file(body.path)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/files/write")
async def sandbox_write_file(
    body: FileWriteRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await write_workspace_file(db, current_user.id, body.path, body.content, body.note)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc


@router.post("/files/delete")
async def sandbox_delete_file(
    body: FileDeleteRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await delete_workspace_file(db, current_user.id, body.path, body.note)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/terminal")
async def sandbox_terminal(
    body: TerminalRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await run_terminal_command(db, current_user.id, body.command, body.cwd, body.timeout)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except NotADirectoryError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/git")
async def sandbox_git(
    body: GitRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await run_git_action(db, current_user.id, body.action, body.message, body.cwd)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
