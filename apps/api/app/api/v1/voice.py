from __future__ import annotations

import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile, WebSocket
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.config import get_settings
from app.db.models import User
from app.db.session import get_db
from app.providers.registry import complete_text, stream_chat_completion
from app.services.documents.ingest import _transcribe_audio_bytes
from app.services.voice import handle_duplex_voice, list_voices, synthesize_speech

router = APIRouter(prefix="/voice", tags=["voice"])


class TTSRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=10_000)
    voice: str | None = None
    engine: str | None = None


class TranslateRequest(BaseModel):
    text: str = Field(..., min_length=1)
    target_lang: str = Field(..., min_length=2)
    source_lang: str | None = None
    model_id: str | None = None


class VisionFrameRequest(BaseModel):
    image_base64: str = Field(..., min_length=10)
    question: str = Field(default="Describe what you see concisely.")
    model_id: str | None = None
    session_context: str = ""


@router.get("/voices")
async def get_voices(
    locale: str | None = Query(default=None),
    current_user: User = Depends(get_current_user),
) -> list[dict[str, Any]]:
    return await list_voices(locale_prefix=locale)


@router.post("/tts")
async def post_tts(
    body: TTSRequest,
    current_user: User = Depends(get_current_user),
) -> Response:
    try:
        audio, mime = await synthesize_speech(body.text, voice=body.voice, engine=body.engine)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"TTS synthesis failed: {exc}") from exc
    if not audio:
        raise HTTPException(status_code=502, detail="TTS returned empty audio stream.")
    return Response(content=audio, media_type=mime, headers={"Content-Disposition": 'inline; filename="speech.mp3"'})


@router.post("/stt")
async def post_stt(
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    suffix = Path(file.filename or "audio.webm").suffix or ".webm"
    data = await file.read()
    await file.close()
    if not data:
        raise HTTPException(status_code=400, detail="Empty audio upload.")

    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(data)
        tmp_path = Path(tmp.name)

    try:
        transcript, engine_or_note = await _transcribe_audio_bytes(tmp_path, file.content_type or "audio/webm")
    finally:
        tmp_path.unlink(missing_ok=True)

    if transcript:
        return {"ok": True, "text": transcript, "engine": engine_or_note}
    return {"ok": False, "text": "", "status": "unavailable", "message": engine_or_note}


@router.post("/translate")
async def post_translate(
    body: TranslateRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    settings = get_settings()
    model_id = body.model_id or settings.default_fast_model
    src_note = f" from {body.source_lang}" if body.source_lang else ""
    prompt = f"Translate the following text{src_note} into {body.target_lang}. Return ONLY the translated text.\n\n{body.text}"
    translated = await complete_text(
        db,
        model_id,
        prompt,
        system="You are a precise real-time translator. Output only the translation.",
        temperature=0.2,
    )
    return {
        "source_text": body.text,
        "source_lang": body.source_lang or "auto",
        "target_lang": body.target_lang,
        "translated_text": translated.strip(),
        "model_id": model_id,
    }


@router.post("/vision-frame")
async def post_vision_frame(
    body: VisionFrameRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    settings = get_settings()
    model_id = body.model_id or settings.default_vision_model
    img_url = body.image_base64.strip()
    if not img_url.startswith("data:"):
        img_url = f"data:image/jpeg;base64,{img_url}"

    messages: list[dict[str, Any]] = [
        {
            "role": "system",
            "content": "You analyze live camera or screen frames clearly and concisely."
            + (f"\nSession context: {body.session_context}" if body.session_context else ""),
        },
        {
            "role": "user",
            "content": [
                {"type": "text", "text": body.question},
                {"type": "image_url", "image_url": {"url": img_url}},
            ],
        },
    ]

    answer = ""
    async for event in stream_chat_completion(db, model_id, messages, temperature=0.4, thinking_effort="low"):
        if event.get("type") == "token":
            answer += str(event.get("delta") or "")
    return {"answer": answer.strip(), "model_id": model_id}


@router.websocket("/duplex")
async def ws_duplex(websocket: WebSocket) -> None:
    await handle_duplex_voice(websocket)
