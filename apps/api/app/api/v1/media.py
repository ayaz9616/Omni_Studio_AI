from __future__ import annotations

import base64
from pathlib import Path
from typing import Any, Iterator

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.db.models import MediaItem, User
from app.db.session import get_db
from app.services.media import (
    edit_image,
    generate_audio,
    generate_chart_spec,
    generate_image,
    generate_video,
    get_media_capabilities,
    serialize_media_item,
)
from app.services.voice import generate_podcast

router = APIRouter(prefix="/media", tags=["media"])


class ImageGenRequest(BaseModel):
    prompt: str = Field(..., min_length=1)
    model: str | None = None
    size: str = "1024x1024"
    style: str | None = None


class VideoGenRequest(BaseModel):
    prompt: str = Field(..., min_length=1)
    model: str | None = None
    image_base64: str | None = None
    duration: int | None = Field(default=None, ge=1, le=60)


class AudioGenRequest(BaseModel):
    prompt: str = Field(..., min_length=1)
    model: str | None = None
    duration: int | None = Field(default=None, ge=1, le=300)
    voice: str = "alloy"


class PodcastGenRequest(BaseModel):
    file_ids: list[str] | None = None
    text: str | None = None
    topic: str | None = None
    host_a_voice: str | None = None
    host_b_voice: str | None = None
    model_id: str | None = None


class ChartGenRequest(BaseModel):
    data_csv_or_json: str = Field(..., min_length=2)
    goal: str = ""
    model_id: str | None = None


def _strip_data_uri(b64: str) -> bytes:
    raw = b64.strip()
    if "," in raw and raw.startswith("data:"):
        raw = raw.split(",", 1)[1]
    return base64.b64decode(raw)


def _iter_media_range(path: Path, start: int, end: int, chunk_size: int = 64 * 1024) -> Iterator[bytes]:
    with path.open("rb") as fh:
        fh.seek(start)
        remaining = end - start + 1
        while remaining > 0:
            chunk = fh.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


@router.get("")
async def list_media(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[dict[str, Any]]:
    res = await db.execute(
        select(MediaItem).where(MediaItem.user_id == current_user.id).order_by(desc(MediaItem.created_at))
    )
    return [serialize_media_item(m) for m in res.scalars().all()]


@router.get("/capabilities")
async def media_capabilities(
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await get_media_capabilities()


@router.get("/{media_id}/raw")
async def get_media_raw(
    media_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    res = await db.execute(
        select(MediaItem).where(MediaItem.id == media_id, MediaItem.user_id == current_user.id)
    )
    item = res.scalar_one_or_none()
    if not item or not item.file_path:
        raise HTTPException(status_code=404, detail="Media item not found.")

    path = Path(item.file_path)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Media file not found on disk.")

    file_size = path.stat().st_size
    mime = item.mime_type or "application/octet-stream"
    headers = {"Accept-Ranges": "bytes", "Content-Disposition": f'inline; filename="{path.name}"'}
    range_header = request.headers.get("range")
    if range_header and range_header.lower().startswith("bytes="):
        spec = range_header[6:].split(",")[0].strip()
        try:
            s_str, e_str = spec.split("-", 1)
            start = int(s_str) if s_str else 0
            end = int(e_str) if e_str else file_size - 1
            if start < 0 or end >= file_size or start > end:
                raise ValueError("Invalid range")
        except ValueError:
            raise HTTPException(status_code=416, detail="Requested range not satisfiable.")
        headers.update({"Content-Range": f"bytes {start}-{end}/{file_size}", "Content-Length": str(end - start + 1)})
        return StreamingResponse(_iter_media_range(path, start, end), status_code=206, media_type=mime, headers=headers)

    return FileResponse(path=str(path), media_type=mime, headers=headers)


@router.delete("/{media_id}")
async def delete_media(
    media_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    res = await db.execute(
        select(MediaItem).where(MediaItem.id == media_id, MediaItem.user_id == current_user.id)
    )
    item = res.scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=404, detail="Media item not found.")
    path = Path(item.file_path) if item.file_path else None
    await db.delete(item)
    await db.commit()
    if path and path.exists() and path.is_file():
        try:
            path.unlink()
        except OSError:
            pass
    return {"ok": True, "id": media_id}


@router.post("/image")
async def create_image(
    body: ImageGenRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await generate_image(db, current_user.id, body.prompt, body.model, body.size, body.style)


@router.post("/image/edit")
async def create_image_edit(
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    ctype = (request.headers.get("content-type") or "").lower()
    if "multipart/form-data" in ctype:
        form = await request.form()
        image_file = form.get("image")
        prompt = str(form.get("prompt") or "").strip()
        model = str(form.get("model") or "").strip() or None
        mask_file = form.get("mask")
        if image_file is None or not prompt:
            raise HTTPException(status_code=400, detail="Multipart image edit requires 'image' and 'prompt'.")
        image_bytes = await image_file.read()  # type: ignore[union-attr]
        filename = getattr(image_file, "filename", "image.png") or "image.png"
        mask_bytes = await mask_file.read() if mask_file is not None else None  # type: ignore[union-attr]
    else:
        body = await request.json()
        prompt = str(body.get("prompt") or "").strip()
        img_b64 = str(body.get("image_base64") or "").strip()
        mask_b64 = str(body.get("mask_base64") or "").strip()
        model = str(body.get("model") or "").strip() or None
        filename = "image.png"
        if not img_b64 or not prompt:
            raise HTTPException(status_code=400, detail="JSON image edit requires 'image_base64' and 'prompt'.")
        try:
            image_bytes = _strip_data_uri(img_b64)
            mask_bytes = _strip_data_uri(mask_b64) if mask_b64 else None
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid base64 image payload: {exc}") from exc

    return await edit_image(db, current_user.id, image_bytes, prompt, mask_bytes, model, filename)


@router.post("/video")
async def create_video(
    body: VideoGenRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await generate_video(db, current_user.id, body.prompt, body.model, body.image_base64, body.duration)


@router.post("/audio")
async def create_audio(
    body: AudioGenRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    return await generate_audio(db, current_user.id, body.prompt, body.model, body.duration, body.voice)


@router.post("/podcast")
async def create_podcast(
    body: PodcastGenRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await generate_podcast(
            db=db,
            user_id=current_user.id,
            file_ids=body.file_ids,
            text=body.text,
            topic=body.topic,
            host_a_voice=body.host_a_voice,
            host_b_voice=body.host_b_voice,
            model_id=body.model_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Podcast generation failed: {exc}") from exc


@router.post("/chart")
async def create_chart(
    body: ChartGenRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    try:
        return await generate_chart_spec(db, body.data_csv_or_json, body.goal, body.model_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Chart generation failed: {exc}") from exc
