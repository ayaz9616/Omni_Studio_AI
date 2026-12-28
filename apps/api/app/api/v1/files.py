from __future__ import annotations

import mimetypes
import re
import uuid
from pathlib import Path
from typing import Any, Iterator

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import get_settings
from app.db.models import FileRecord, User
from app.db.session import get_db
from app.services.documents import extract_file_content, fetch_youtube_transcript, index_file_chunks, retrieve_relevant_chunks

router = APIRouter(prefix="/files", tags=["files"])


def _safe_filename(name: str) -> str:
    base = Path(name or "upload.bin").name
    cleaned = re.sub(r"[^A-Za-z0-9._ -]+", "_", base).strip(" ._")
    return (cleaned or "upload.bin")[:180]


def _serialize_file(rec: FileRecord, include_preview: bool = False) -> dict[str, Any]:
    meta = dict(rec.metadata_json or {})
    preview = meta.pop("preview_data", None)
    data: dict[str, Any] = {
        "id": rec.id,
        "project_id": rec.project_id,
        "conversation_id": rec.conversation_id,
        "filename": rec.filename,
        "mime_type": rec.mime_type,
        "file_kind": rec.file_kind,
        "size_bytes": rec.size_bytes,
        "page_count": rec.page_count,
        "index_status": rec.index_status,
        "text_preview": (rec.extracted_text or "")[:600],
        "metadata": meta,
        "raw_url": f"/api/v1/files/{rec.id}/raw",
        "preview_url": f"/api/v1/files/{rec.id}/preview",
        "created_at": rec.created_at.isoformat(),
    }
    if include_preview:
        data["preview"] = preview or {"kind": rec.file_kind, "content": (rec.extracted_text or "")[:50_000]}
    return data


def _iter_file_range(path: Path, start: int, end: int, chunk_size: int = 64 * 1024) -> Iterator[bytes]:
    with path.open("rb") as fh:
        fh.seek(start)
        remaining = end - start + 1
        while remaining > 0:
            chunk = fh.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


class YouTubeIngestRequest(BaseModel):
    url: str = Field(..., min_length=5)
    project_id: str | None = None
    conversation_id: str | None = None


class FileSearchRequest(BaseModel):
    query: str = Field(..., min_length=1)
    project_id: str | None = None
    file_ids: list[str] | None = None
    top_k: int = Field(default=6, ge=1, le=25)


@router.post("/upload", status_code=201)
async def upload_file(
    file: UploadFile = File(...),
    project_id: str | None = Form(default=None),
    conversation_id: str | None = Form(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    settings = get_settings()
    settings.ensure_dirs()
    safe_name = _safe_filename(file.filename or "file.bin")
    mime_type = file.content_type or mimetypes.guess_type(safe_name)[0] or "application/octet-stream"

    max_bytes = settings.max_upload_mb * 1024 * 1024
    user_dir = settings.upload_dir / current_user.id
    user_dir.mkdir(parents=True, exist_ok=True)
    disk_name = f"{uuid.uuid4().hex}_{safe_name}"
    dest = user_dir / disk_name

    size = 0
    try:
        with dest.open("wb") as out:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > max_bytes:
                    out.close()
                    dest.unlink(missing_ok=True)
                    raise HTTPException(status_code=413, detail=f"File exceeds {settings.max_upload_mb} MB upload limit.")
                out.write(chunk)
    finally:
        await file.close()

    extracted = await extract_file_content(dest, safe_name, mime_type)
    meta = dict(extracted.get("metadata") or {})
    meta["preview_data"] = extracted.get("preview_data") or {}

    rec = FileRecord(
        user_id=current_user.id,
        project_id=project_id or None,
        conversation_id=conversation_id or None,
        filename=safe_name,
        storage_path=str(dest),
        mime_type=mime_type,
        file_kind=extracted.get("file_kind", "document"),
        size_bytes=size,
        page_count=extracted.get("page_count"),
        extracted_text=extracted.get("extracted_text", ""),
        index_status="pending",
        metadata_json=meta,
    )
    db.add(rec)
    await db.commit()
    await db.refresh(rec)

    chunk_count = await index_file_chunks(db, rec, extracted.get("pages"))
    await db.refresh(rec)
    payload = _serialize_file(rec)
    payload["chunk_count"] = chunk_count
    return payload


@router.get("")
async def list_files(
    project_id: str | None = Query(default=None),
    conversation_id: str | None = Query(default=None),
    file_kind: str | None = Query(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[dict[str, Any]]:
    stmt = select(FileRecord).where(FileRecord.user_id == current_user.id)
    if project_id:
        stmt = stmt.where(FileRecord.project_id == project_id)
    if conversation_id:
        stmt = stmt.where(FileRecord.conversation_id == conversation_id)
    if file_kind:
        stmt = stmt.where(FileRecord.file_kind == file_kind)
    stmt = stmt.order_by(desc(FileRecord.created_at))
    res = await db.execute(stmt)
    return [_serialize_file(r) for r in res.scalars().all()]


@router.get("/{file_id}")
async def get_file(
    file_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    res = await db.execute(
        select(FileRecord).where(FileRecord.id == file_id, FileRecord.user_id == current_user.id)
    )
    rec = res.scalar_one_or_none()
    if not rec:
        raise HTTPException(status_code=404, detail="File not found.")
    return _serialize_file(rec)


@router.get("/{file_id}/raw")
async def get_file_raw(
    file_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    res = await db.execute(
        select(FileRecord).where(FileRecord.id == file_id, FileRecord.user_id == current_user.id)
    )
    rec = res.scalar_one_or_none()
    if not rec:
        raise HTTPException(status_code=404, detail="File not found.")

    path = Path(rec.storage_path)
    if not path.exists() or not path.is_file():
        raise HTTPException(status_code=404, detail="Stored file bytes not found.")

    file_size = path.stat().st_size
    media_type = rec.mime_type or mimetypes.guess_type(rec.filename)[0] or "application/octet-stream"
    safe_disp = rec.filename.replace('"', "")
    base_headers = {
        "Content-Disposition": f'inline; filename="{safe_disp}"',
        "Accept-Ranges": "bytes",
    }

    range_header = request.headers.get("range")
    if range_header and range_header.lower().startswith("bytes="):
        spec = range_header[6:].split(",")[0].strip()
        try:
            start_str, end_str = spec.split("-", 1)
            start = int(start_str) if start_str else 0
            end = int(end_str) if end_str else file_size - 1
            if start < 0 or end >= file_size or start > end:
                raise ValueError("Invalid range")
        except ValueError:
            raise HTTPException(status_code=416, detail="Requested range not satisfiable.")
        headers = {
            **base_headers,
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Content-Length": str(end - start + 1),
        }
        return StreamingResponse(
            _iter_file_range(path, start, end),
            status_code=206,
            media_type=media_type,
            headers=headers,
        )

    return FileResponse(path=str(path), media_type=media_type, headers=base_headers)


@router.get("/{file_id}/preview")
async def get_file_preview(
    file_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    res = await db.execute(
        select(FileRecord).where(FileRecord.id == file_id, FileRecord.user_id == current_user.id)
    )
    rec = res.scalar_one_or_none()
    if not rec:
        raise HTTPException(status_code=404, detail="File not found.")
    return _serialize_file(rec, include_preview=True)


@router.post("/youtube", status_code=201)
async def ingest_youtube(
    body: YouTubeIngestRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        data = await fetch_youtube_transcript(body.url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Failed to fetch YouTube transcript: {exc}") from exc

    settings = get_settings()
    user_dir = settings.upload_dir / current_user.id
    user_dir.mkdir(parents=True, exist_ok=True)
    transcript_path = user_dir / f"youtube_{data['video_id']}_{uuid.uuid4().hex[:6]}.txt"
    transcript_text = data["extracted_text"]
    transcript_path.write_text(transcript_text, encoding="utf-8")

    meta = dict(data["metadata"])
    meta["preview_data"] = data["preview_data"]

    rec = FileRecord(
        user_id=current_user.id,
        project_id=body.project_id or None,
        conversation_id=body.conversation_id or None,
        filename=f"youtube_{data['video_id']}.txt",
        storage_path=str(transcript_path),
        mime_type="text/plain",
        file_kind="youtube",
        size_bytes=len(transcript_text.encode("utf-8")),
        page_count=data["page_count"],
        extracted_text=transcript_text,
        index_status="pending",
        metadata_json=meta,
    )
    db.add(rec)
    await db.commit()
    await db.refresh(rec)

    chunk_count = await index_file_chunks(db, rec, data["pages"])
    await db.refresh(rec)
    payload = _serialize_file(rec, include_preview=True)
    payload["chunk_count"] = chunk_count
    return payload


@router.post("/search")
async def search_files(
    body: FileSearchRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    hits = await retrieve_relevant_chunks(
        db=db,
        user_id=current_user.id,
        query=body.query,
        project_id=body.project_id,
        file_ids=body.file_ids,
        top_k=body.top_k,
    )
    return {"query": body.query, "results": hits, "count": len(hits)}


@router.delete("/{file_id}")
async def delete_file(
    file_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    res = await db.execute(
        select(FileRecord).where(FileRecord.id == file_id, FileRecord.user_id == current_user.id)
    )
    rec = res.scalar_one_or_none()
    if not rec:
        raise HTTPException(status_code=404, detail="File not found.")
    path = Path(rec.storage_path)
    await db.delete(rec)
    await db.commit()
    if path.exists() and path.is_file():
        try:
            path.unlink()
        except OSError:
            pass
    return {"ok": True, "id": file_id}
